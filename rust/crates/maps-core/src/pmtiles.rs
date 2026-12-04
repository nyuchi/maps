//! A `PMTiles` v3 reader over HTTP-style range reads (mirrors what the
//! `pmtiles` JavaScript library does for `src/archive.ts`).
//!
//! The archive is never read whole: the header and root directory come from
//! one read of the first 16 KiB, a directory or tile is one range read. Reads
//! carry the archive's `ETag` as a precondition, so a replaced archive is
//! noticed and the caches are dropped.

use std::cell::RefCell;
use std::collections::HashMap;
use std::io::Read;
use std::rc::Rc;

use flate2::read::GzDecoder;

/// Bytes read first: the 127-byte header and, usually, the root directory.
pub const INITIAL_READ: u64 = 16_384;
const HEADER_LEN: usize = 127;
const MAX_DEPTH: usize = 4;
/// Refuse to inflate more than this (a decompression bomb guard).
const MAX_INFLATED: u64 = 64 * 1024 * 1024;
/// Bound on cached directories per isolate.
const CACHE_CAPACITY: usize = 200;

/// Why a read failed.
#[derive(Debug, PartialEq, Eq)]
pub enum Error {
    /// The archive object is absent.
    Missing(String),
    /// The archive changed between two reads (`ETag` precondition failed).
    EtagMismatch,
    /// Not a `PMTiles` v3 archive, or a malformed one.
    Format(String),
    /// A storage fault.
    Source(String),
}

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Missing(k) => write!(f, "archive not found: {k}"),
            Self::EtagMismatch => write!(f, "archive etag mismatch"),
            Self::Format(m) => write!(f, "{m}"),
            Self::Source(m) => write!(f, "source error: {m}"),
        }
    }
}

impl std::error::Error for Error {}

/// Bytes read, with the object's `ETag` (without quotes).
#[derive(Debug, Clone)]
pub struct Range {
    pub data: Vec<u8>,
    pub etag: Option<String>,
}

/// A source of byte ranges (R2 in the Worker, memory in tests).
#[allow(async_fn_in_trait)]
pub trait RangeSource {
    /// A stable identity, part of every cache key.
    fn key(&self) -> &str;

    /// Read `length` bytes from `offset`. When `etag` is given and no longer
    /// matches, return [`Error::EtagMismatch`]. An absent object is
    /// [`Error::Missing`].
    async fn read(&self, offset: u64, length: u64, etag: Option<&str>) -> Result<Range, Error>;
}

/// Tile payload kind.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TileType {
    Unknown,
    Mvt,
    Png,
    Jpeg,
    Webp,
    Avif,
    Mlt,
}

/// Compression of directories or tiles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Compression {
    Unknown,
    None,
    Gzip,
    Brotli,
    Zstd,
}

impl TileType {
    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::Mvt,
            2 => Self::Png,
            3 => Self::Jpeg,
            4 => Self::Webp,
            5 => Self::Avif,
            6 => Self::Mlt,
            _ => Self::Unknown,
        }
    }

    /// File extension used in URLs.
    #[must_use]
    pub fn ext(self) -> Option<&'static str> {
        match self {
            Self::Mvt => Some("mvt"),
            Self::Png => Some("png"),
            Self::Jpeg => Some("jpg"),
            Self::Webp => Some("webp"),
            Self::Avif => Some("avif"),
            Self::Mlt => Some("mlt"),
            Self::Unknown => None,
        }
    }
}

impl Compression {
    fn from_u8(v: u8) -> Self {
        match v {
            1 => Self::None,
            2 => Self::Gzip,
            3 => Self::Brotli,
            4 => Self::Zstd,
            _ => Self::Unknown,
        }
    }
}

/// The 127-byte header.
#[derive(Debug, Clone, PartialEq)]
pub struct Header {
    pub root_dir_offset: u64,
    pub root_dir_length: u64,
    pub json_metadata_offset: u64,
    pub json_metadata_length: u64,
    pub leaf_dirs_offset: u64,
    pub leaf_dirs_length: u64,
    pub tile_data_offset: u64,
    pub tile_data_length: u64,
    pub num_addressed_tiles: u64,
    pub num_tile_entries: u64,
    pub num_tile_contents: u64,
    pub clustered: bool,
    pub internal_compression: Compression,
    pub tile_compression: Compression,
    pub tile_type: TileType,
    pub min_zoom: u8,
    pub max_zoom: u8,
    pub min_lon: f64,
    pub min_lat: f64,
    pub max_lon: f64,
    pub max_lat: f64,
    pub center_zoom: u8,
    pub center_lon: f64,
    pub center_lat: f64,
    /// The archive object's `ETag`.
    pub etag: Option<String>,
}

fn u64_at(b: &[u8], at: usize) -> u64 {
    let mut a = [0u8; 8];
    a.copy_from_slice(&b[at..at + 8]);
    u64::from_le_bytes(a)
}

fn e7_at(b: &[u8], at: usize) -> f64 {
    let mut a = [0u8; 4];
    a.copy_from_slice(&b[at..at + 4]);
    f64::from(i32::from_le_bytes(a)) / 10_000_000.0
}

/// Parse a header.
///
/// # Errors
/// [`Error::Format`] for a wrong magic number, version or length.
pub fn parse_header(b: &[u8], etag: Option<String>) -> Result<Header, Error> {
    if b.len() < HEADER_LEN || &b[0..7] != b"PMTiles" {
        return Err(Error::Format(
            "Wrong magic number for PMTiles archive".into(),
        ));
    }
    if b[7] != 3 {
        return Err(Error::Format(format!(
            "Archive is not v3 (version {})",
            b[7]
        )));
    }
    Ok(Header {
        root_dir_offset: u64_at(b, 8),
        root_dir_length: u64_at(b, 16),
        json_metadata_offset: u64_at(b, 24),
        json_metadata_length: u64_at(b, 32),
        leaf_dirs_offset: u64_at(b, 40),
        leaf_dirs_length: u64_at(b, 48),
        tile_data_offset: u64_at(b, 56),
        tile_data_length: u64_at(b, 64),
        num_addressed_tiles: u64_at(b, 72),
        num_tile_entries: u64_at(b, 80),
        num_tile_contents: u64_at(b, 88),
        clustered: b[96] == 1,
        internal_compression: Compression::from_u8(b[97]),
        tile_compression: Compression::from_u8(b[98]),
        tile_type: TileType::from_u8(b[99]),
        min_zoom: b[100],
        max_zoom: b[101],
        min_lon: e7_at(b, 102),
        min_lat: e7_at(b, 106),
        max_lon: e7_at(b, 110),
        max_lat: e7_at(b, 114),
        center_zoom: b[118],
        center_lon: e7_at(b, 119),
        center_lat: e7_at(b, 123),
        etag,
    })
}

/// One directory entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Entry {
    pub tile_id: u64,
    pub offset: u64,
    pub length: u64,
    /// 0 means the entry points at a leaf directory.
    pub run_length: u64,
}

struct Varints<'a> {
    b: &'a [u8],
    at: usize,
}

impl Varints<'_> {
    fn next(&mut self) -> Result<u64, Error> {
        let mut result: u64 = 0;
        let mut shift = 0u32;
        loop {
            let byte = *self
                .b
                .get(self.at)
                .ok_or_else(|| Error::Format("truncated directory".into()))?;
            self.at += 1;
            if shift >= 64 {
                return Err(Error::Format("varint too long".into()));
            }
            result |= u64::from(byte & 0x7f) << shift;
            if byte < 0x80 {
                return Ok(result);
            }
            shift += 7;
        }
    }
}

/// Parse a directory (already decompressed).
///
/// # Errors
/// [`Error::Format`] for a truncated or absurd directory.
pub fn parse_directory(b: &[u8]) -> Result<Vec<Entry>, Error> {
    let mut v = Varints { b, at: 0 };
    let n = usize::try_from(v.next()?).map_err(|_| Error::Format("directory too large".into()))?;
    if n > b.len() {
        return Err(Error::Format(
            "directory entry count exceeds its size".into(),
        ));
    }
    let mut entries = vec![
        Entry {
            tile_id: 0,
            offset: 0,
            length: 0,
            run_length: 0
        };
        n
    ];
    let mut last = 0u64;
    for e in &mut entries {
        last = last.wrapping_add(v.next()?);
        e.tile_id = last;
    }
    for e in &mut entries {
        e.run_length = v.next()?;
    }
    for e in &mut entries {
        e.length = v.next()?;
    }
    for i in 0..n {
        let off = v.next()?;
        entries[i].offset = if i > 0 && off == 0 {
            entries[i - 1].offset.wrapping_add(entries[i - 1].length)
        } else {
            off.wrapping_sub(1)
        };
    }
    Ok(entries)
}

/// The entry covering `tile_id`, or a leaf pointer, by binary search.
#[must_use]
pub fn find_tile(entries: &[Entry], tile_id: u64) -> Option<Entry> {
    let (mut m, mut n): (i64, i64) = (0, i64::try_from(entries.len()).ok()? - 1);
    while m <= n {
        let k = (n + m) >> 1;
        let e = entries[usize::try_from(k).ok()?];
        match tile_id.cmp(&e.tile_id) {
            std::cmp::Ordering::Greater => m = k + 1,
            std::cmp::Ordering::Less => n = k - 1,
            std::cmp::Ordering::Equal => return Some(e),
        }
    }
    if n >= 0 {
        let e = entries[usize::try_from(n).ok()?];
        if e.run_length == 0 || tile_id - e.tile_id < e.run_length {
            return Some(e);
        }
    }
    None
}

/// Signed on purpose: like the JavaScript library, the rotation may take a
/// coordinate negative and the next `& s` reads its two's complement bits.
fn rotate(n: i64, x: i64, y: i64, rx: i64, ry: i64) -> (i64, i64) {
    if ry == 0 {
        let (x, y) = if rx == 1 {
            (n - 1 - x, n - 1 - y)
        } else {
            (x, y)
        };
        return (y, x);
    }
    (x, y)
}

/// The Hilbert-curve tile id of z/x/y.
///
/// # Errors
/// [`Error::Format`] when the zoom exceeds 26 or x/y fall outside the zoom.
pub fn zxy_to_tile_id(z: u32, x: u64, y: u64) -> Result<u64, Error> {
    if z > 26 {
        return Err(Error::Format(
            "Tile zoom level exceeds max safe number limit (26)".into(),
        ));
    }
    let side = 1u64 << z;
    if x >= side || y >= side {
        return Err(Error::Format("tile x/y outside zoom level bounds".into()));
    }
    let acc: u64 = (0..z).map(|i| 1u64 << (2 * i)).sum();
    let (mut tx, mut ty) = (i64::try_from(x).unwrap_or(0), i64::try_from(y).unwrap_or(0));
    let mut d = 0u64;
    let mut s = i64::try_from(side / 2).unwrap_or(0);
    while s > 0 {
        let rx = i64::from(tx & s > 0);
        let ry = i64::from(ty & s > 0);
        d += (s as u64) * (s as u64) * (((3 * rx) ^ ry) as u64);
        (tx, ty) = rotate(s, tx, ty, rx, ry);
        s /= 2;
    }
    Ok(acc + d)
}

/// Inflate gzip bytes (bounded).
///
/// # Errors
/// [`Error::Format`] for corrupt or oversized input.
pub fn gunzip(bytes: &[u8]) -> Result<Vec<u8>, Error> {
    let mut out = Vec::new();
    GzDecoder::new(bytes)
        .take(MAX_INFLATED + 1)
        .read_to_end(&mut out)
        .map_err(|e| Error::Format(format!("gzip: {e}")))?;
    if out.len() as u64 > MAX_INFLATED {
        return Err(Error::Format("inflated data too large".into()));
    }
    Ok(out)
}

fn decompress(bytes: &[u8], how: Compression) -> Result<Vec<u8>, Error> {
    match how {
        Compression::None | Compression::Unknown => Ok(bytes.to_vec()),
        Compression::Gzip => gunzip(bytes),
        other => Err(Error::Format(format!(
            "Compression method {other:?} not supported"
        ))),
    }
}

/// A tile found in the archive: its bytes, still compressed as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FoundTile {
    pub data: Vec<u8>,
}

type DirKey = String;

/// Per-isolate caches of headers and directories. Only values that resolved
/// are stored, so a missing archive or a transient fault is never cached.
#[derive(Default)]
pub struct Caches {
    headers: RefCell<HashMap<String, Header>>,
    dirs: RefCell<HashMap<DirKey, Rc<Vec<Entry>>>>,
}

impl Caches {
    /// Drop everything cached for one archive key.
    pub fn invalidate(&self, key: &str) {
        self.headers.borrow_mut().remove(key);
        let prefix = format!("{key}|");
        self.dirs
            .borrow_mut()
            .retain(|k, _| !k.starts_with(&prefix));
    }

    fn put_dir(&self, key: DirKey, dir: Rc<Vec<Entry>>) {
        let mut dirs = self.dirs.borrow_mut();
        if dirs.len() >= CACHE_CAPACITY {
            dirs.clear();
        }
        dirs.insert(key, dir);
    }
}

/// A reader over one archive.
pub struct Archive<'a, S: RangeSource> {
    source: &'a S,
    caches: &'a Caches,
}

impl<'a, S: RangeSource> Archive<'a, S> {
    /// Open (lazily) the archive behind `source`.
    #[must_use]
    pub fn new(source: &'a S, caches: &'a Caches) -> Self {
        Self { source, caches }
    }

    /// The header, from the cache or one read of the first 16 KiB (which also
    /// primes the root directory).
    ///
    /// # Errors
    /// Any [`Error`] of the source or the format.
    pub async fn header(&self) -> Result<Header, Error> {
        let key = self.source.key();
        if let Some(h) = self.caches.headers.borrow().get(key) {
            return Ok(h.clone());
        }
        let resp = self.source.read(0, INITIAL_READ, None).await?;
        let header = parse_header(&resp.data, resp.etag)?;
        let root_end = header.root_dir_offset + header.root_dir_length;
        if let Ok(end) = usize::try_from(root_end)
            && end <= resp.data.len()
        {
            let start = usize::try_from(header.root_dir_offset).unwrap_or(0);
            let bytes = decompress(&resp.data[start..end], header.internal_compression)?;
            let dir = parse_directory(&bytes)?;
            let dk = dir_key(
                key,
                header.etag.as_deref(),
                header.root_dir_offset,
                header.root_dir_length,
            );
            self.caches.put_dir(dk, Rc::new(dir));
        }
        self.caches
            .headers
            .borrow_mut()
            .insert(key.to_string(), header.clone());
        Ok(header)
    }

    async fn directory(
        &self,
        header: &Header,
        offset: u64,
        length: u64,
    ) -> Result<Rc<Vec<Entry>>, Error> {
        let key = dir_key(self.source.key(), header.etag.as_deref(), offset, length);
        if let Some(d) = self.caches.dirs.borrow().get(&key) {
            return Ok(Rc::clone(d));
        }
        let resp = self
            .source
            .read(offset, length, header.etag.as_deref())
            .await?;
        let bytes = decompress(&resp.data, header.internal_compression)?;
        let dir = Rc::new(parse_directory(&bytes)?);
        self.caches.put_dir(key, Rc::clone(&dir));
        Ok(dir)
    }

    /// Fetch one tile. `None` when the archive holds no data there.
    ///
    /// # Errors
    /// Any [`Error`]; an `ETag` mismatch is retried once with fresh caches.
    pub async fn get_zxy(&self, z: u32, x: u64, y: u64) -> Result<Option<FoundTile>, Error> {
        match self.get_zxy_once(z, x, y).await {
            Err(Error::EtagMismatch) => {
                self.caches.invalidate(self.source.key());
                self.get_zxy_once(z, x, y).await
            }
            other => other,
        }
    }

    async fn get_zxy_once(&self, z: u32, x: u64, y: u64) -> Result<Option<FoundTile>, Error> {
        let tile_id = zxy_to_tile_id(z, x, y)?;
        let header = self.header().await?;
        if z < u32::from(header.min_zoom) || z > u32::from(header.max_zoom) {
            return Ok(None);
        }
        let (mut offset, mut length) = (header.root_dir_offset, header.root_dir_length);
        for _ in 0..MAX_DEPTH {
            let dir = self.directory(&header, offset, length).await?;
            let Some(entry) = find_tile(&dir, tile_id) else {
                return Ok(None);
            };
            if entry.run_length > 0 {
                let resp = self
                    .source
                    .read(
                        header.tile_data_offset + entry.offset,
                        entry.length,
                        header.etag.as_deref(),
                    )
                    .await?;
                return Ok(Some(FoundTile { data: resp.data }));
            }
            offset = header.leaf_dirs_offset + entry.offset;
            length = entry.length;
        }
        Err(Error::Format("Maximum directory depth exceeded".into()))
    }

    /// The archive's JSON metadata block, parsed. Only none and gzip are
    /// handled; anything else yields `None` (metadata only enriches
    /// `TileJSON`).
    ///
    /// # Errors
    /// A source error; a bad metadata block is `Ok(None)`.
    pub async fn metadata(&self, header: &Header) -> Result<Option<serde_json::Value>, Error> {
        let resp = self
            .source
            .read(
                header.json_metadata_offset,
                header.json_metadata_length,
                header.etag.as_deref(),
            )
            .await?;
        Ok(decode_metadata(&resp.data, header.internal_compression))
    }
}

fn dir_key(key: &str, etag: Option<&str>, offset: u64, length: u64) -> DirKey {
    format!("{key}|{}|{offset}|{length}", etag.unwrap_or(""))
}

/// Parse the JSON metadata block (`None` for anything unusable).
#[must_use]
pub fn decode_metadata(bytes: &[u8], compression: Compression) -> Option<serde_json::Value> {
    let raw = match compression {
        Compression::Gzip => gunzip(bytes).ok()?,
        Compression::None | Compression::Unknown => bytes.to_vec(),
        _ => return None,
    };
    let parsed: serde_json::Value = serde_json::from_slice(&raw).ok()?;
    parsed.is_object().then_some(parsed)
}

/// Content type of a tile extension.
#[must_use]
pub fn content_type(ext: &str) -> &'static str {
    match ext {
        "mvt" => "application/vnd.mapbox-vector-tile",
        "mlt" => "application/vnd.maplibre-vector-tile",
        "png" => "image/png",
        "jpg" => "image/jpeg",
        "webp" => "image/webp",
        "avif" => "image/avif",
        _ => "application/octet-stream",
    }
}

/// The `Content-Encoding` of stored tile bytes, or an error when the archive
/// uses a compression the edge cannot pass through.
///
/// # Errors
/// A message naming the unsupported compression.
pub fn tile_encoding(header: &Header) -> Result<Option<&'static str>, String> {
    match header.tile_compression {
        Compression::Gzip => Ok(Some("gzip")),
        Compression::None | Compression::Unknown => Ok(None),
        other => Err(format!("tile compression {other:?} is not supported")),
    }
}

/// Test support: build small archives (the same layout `test/helpers.ts`
/// builds), so the reader is exercised against real bytes.
pub mod fixture {
    use super::zxy_to_tile_id;
    use std::io::Write;

    fn put_varint(out: &mut Vec<u8>, mut v: u64) {
        while v >= 0x80 {
            out.push((v & 0x7f) as u8 | 0x80);
            v >>= 7;
        }
        out.push(v as u8);
    }

    /// Gzip bytes.
    ///
    /// # Panics
    /// Never in practice (writes to a `Vec`).
    #[must_use]
    pub fn gzip(data: &[u8]) -> Vec<u8> {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    }

    /// One tile to store.
    pub struct Tile {
        pub z: u32,
        pub x: u64,
        pub y: u64,
        pub data: Vec<u8>,
    }

    /// Archive options.
    pub struct Options {
        pub tile_type: u8,
        pub tile_compression: u8,
        pub min_zoom: u8,
        pub max_zoom: u8,
        pub bounds_e7: [i32; 4],
        pub center: (u8, i32, i32),
        pub metadata: String,
        /// Put the tiles in a leaf directory instead of the root.
        pub leaf: bool,
        pub num_addressed: Option<u64>,
    }

    impl Default for Options {
        fn default() -> Self {
            Self {
                tile_type: 1,
                tile_compression: 2,
                min_zoom: 0,
                max_zoom: 3,
                bounds_e7: [-1_800_000_000, -850_511_000, 1_800_000_000, 850_511_000],
                center: (0, 0, 0),
                metadata: r#"{"vector_layers":[{"id":"water","fields":{"kind":"String"},"minzoom":0,"maxzoom":3}]}"#.into(),
                leaf: false,
                num_addressed: None,
            }
        }
    }

    fn directory(entries: &[(u64, u64, u64)]) -> Vec<u8> {
        // entries: (tile_id, offset, length), each run length 1, sorted by id.
        let mut out = Vec::new();
        put_varint(&mut out, entries.len() as u64);
        let mut last = 0;
        for (id, _, _) in entries {
            put_varint(&mut out, id - last);
            last = *id;
        }
        for _ in entries {
            put_varint(&mut out, 1);
        }
        for (_, _, len) in entries {
            put_varint(&mut out, *len);
        }
        for (i, (_, off, _)) in entries.iter().enumerate() {
            if i > 0 && *off == entries[i - 1].1 + entries[i - 1].2 {
                put_varint(&mut out, 0);
            } else {
                put_varint(&mut out, off + 1);
            }
        }
        out
    }

    /// Build an archive (internal compression gzip).
    ///
    /// # Panics
    /// If a tile coordinate is invalid.
    #[must_use]
    pub fn build(tiles: &[Tile], o: &Options) -> Vec<u8> {
        let mut sorted: Vec<(u64, &Tile)> = tiles
            .iter()
            .map(|t| (zxy_to_tile_id(t.z, t.x, t.y).unwrap(), t))
            .collect();
        sorted.sort_by_key(|(id, _)| *id);
        let mut data = Vec::new();
        let mut entries = Vec::new();
        for (id, t) in &sorted {
            entries.push((*id, data.len() as u64, t.data.len() as u64));
            data.extend_from_slice(&t.data);
        }
        let leaf_dir = gzip(&directory(&entries));
        let (root, leaf) = if o.leaf {
            let mut root = Vec::new();
            put_varint(&mut root, 1);
            put_varint(&mut root, sorted.first().map_or(0, |(id, _)| *id));
            put_varint(&mut root, 0); // run length 0: leaf pointer
            put_varint(&mut root, leaf_dir.len() as u64);
            put_varint(&mut root, 1); // offset 0, +1
            (gzip(&root), leaf_dir)
        } else {
            (leaf_dir, Vec::new())
        };
        let meta = gzip(o.metadata.as_bytes());
        let mut h = vec![0u8; 127];
        h[..7].copy_from_slice(b"PMTiles");
        h[7] = 3;
        let root_off = 127u64;
        let meta_off = root_off + root.len() as u64;
        let leaf_off = meta_off + meta.len() as u64;
        let data_off = leaf_off + leaf.len() as u64;
        let put64 =
            |h: &mut Vec<u8>, at: usize, v: u64| h[at..at + 8].copy_from_slice(&v.to_le_bytes());
        put64(&mut h, 8, root_off);
        put64(&mut h, 16, root.len() as u64);
        put64(&mut h, 24, meta_off);
        put64(&mut h, 32, meta.len() as u64);
        put64(&mut h, 40, leaf_off);
        put64(&mut h, 48, leaf.len() as u64);
        put64(&mut h, 56, data_off);
        put64(&mut h, 64, data.len() as u64);
        put64(&mut h, 72, o.num_addressed.unwrap_or(sorted.len() as u64));
        put64(&mut h, 80, sorted.len() as u64);
        put64(&mut h, 88, sorted.len() as u64);
        h[96] = 1;
        h[97] = 2; // gzip
        h[98] = o.tile_compression;
        h[99] = o.tile_type;
        h[100] = o.min_zoom;
        h[101] = o.max_zoom;
        for (i, v) in o.bounds_e7.iter().enumerate() {
            h[102 + i * 4..106 + i * 4].copy_from_slice(&v.to_le_bytes());
        }
        h[118] = o.center.0;
        h[119..123].copy_from_slice(&o.center.1.to_le_bytes());
        h[123..127].copy_from_slice(&o.center.2.to_le_bytes());
        let mut out = h;
        out.extend_from_slice(&root);
        out.extend_from_slice(&meta);
        out.extend_from_slice(&leaf);
        out.extend_from_slice(&data);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::fixture::{Options, Tile, build, gzip};
    use super::*;
    use std::cell::Cell;

    struct Mem {
        key: String,
        data: Vec<u8>,
        etag: Cell<&'static str>,
        reads: RefCell<Vec<(u64, u64)>>,
    }

    impl Mem {
        fn new(data: Vec<u8>) -> Self {
            Self {
                key: "tiles/test.pmtiles".into(),
                data,
                etag: Cell::new("e1"),
                reads: RefCell::new(vec![]),
            }
        }
    }

    impl RangeSource for Mem {
        fn key(&self) -> &str {
            &self.key
        }
        async fn read(&self, offset: u64, length: u64, etag: Option<&str>) -> Result<Range, Error> {
            self.reads.borrow_mut().push((offset, length));
            if etag.is_some_and(|e| e != self.etag.get()) {
                return Err(Error::EtagMismatch);
            }
            let start = usize::try_from(offset).unwrap().min(self.data.len());
            let end = usize::try_from(offset + length)
                .unwrap()
                .min(self.data.len());
            Ok(Range {
                data: self.data[start..end].to_vec(),
                etag: Some(self.etag.get().to_string()),
            })
        }
    }

    fn block_on<F: std::future::Future>(f: F) -> F::Output {
        use std::task::{Context, Poll, Waker};
        let waker = Waker::noop();
        let mut cx = Context::from_waker(waker);
        let mut f = std::pin::pin!(f);
        loop {
            if let Poll::Ready(v) = f.as_mut().poll(&mut cx) {
                return v;
            }
        }
    }

    fn tiles() -> Vec<Tile> {
        vec![
            Tile {
                z: 0,
                x: 0,
                y: 0,
                data: gzip(b"world"),
            },
            Tile {
                z: 2,
                x: 1,
                y: 1,
                data: gzip(b"two-one-one"),
            },
            Tile {
                z: 3,
                x: 7,
                y: 0,
                data: gzip(b"three"),
            },
        ]
    }

    #[test]
    fn hilbert_ids_match_the_specification() {
        // Known values from the PMTiles specification and the JS library.
        assert_eq!(zxy_to_tile_id(0, 0, 0).unwrap(), 0);
        assert_eq!(zxy_to_tile_id(1, 0, 0).unwrap(), 1);
        assert_eq!(zxy_to_tile_id(1, 0, 1).unwrap(), 2);
        assert_eq!(zxy_to_tile_id(1, 1, 1).unwrap(), 3);
        assert_eq!(zxy_to_tile_id(1, 1, 0).unwrap(), 4);
        assert_eq!(zxy_to_tile_id(2, 0, 0).unwrap(), 5);
        assert!(zxy_to_tile_id(1, 2, 0).is_err());
        assert!(zxy_to_tile_id(27, 0, 0).is_err());
    }

    #[test]
    fn reads_tiles_through_root_and_leaf_directories() {
        for leaf in [false, true] {
            let bytes = build(
                &tiles(),
                &Options {
                    leaf,
                    ..Options::default()
                },
            );
            let src = Mem::new(bytes);
            let caches = Caches::default();
            let a = Archive::new(&src, &caches);
            let h = block_on(a.header()).unwrap();
            assert_eq!(
                (h.min_zoom, h.max_zoom, h.tile_type, h.tile_compression),
                (0, 3, TileType::Mvt, Compression::Gzip)
            );
            assert_eq!(h.etag.as_deref(), Some("e1"));
            for (z, x, y, want) in [
                (0, 0, 0, "world"),
                (2, 1, 1, "two-one-one"),
                (3, 7, 0, "three"),
            ] {
                let t = block_on(a.get_zxy(z, x, y)).unwrap().expect("tile");
                assert_eq!(
                    gunzip(&t.data).unwrap(),
                    want.as_bytes(),
                    "leaf={leaf} {z}/{x}/{y}"
                );
            }
            assert!(
                block_on(a.get_zxy(2, 0, 0)).unwrap().is_none(),
                "no data here"
            );
            assert!(
                block_on(a.get_zxy(4, 0, 0)).unwrap().is_none(),
                "above max zoom"
            );
        }
    }

    #[test]
    fn every_read_is_a_range_read_and_the_header_is_cached() {
        let src = Mem::new(build(&tiles(), &Options::default()));
        let caches = Caches::default();
        let a = Archive::new(&src, &caches);
        block_on(a.get_zxy(2, 1, 1)).unwrap();
        block_on(a.get_zxy(2, 1, 1)).unwrap();
        let reads = src.reads.borrow();
        assert_eq!(reads[0], (0, INITIAL_READ), "the first read is the header");
        assert!(
            reads.iter().skip(1).all(|(_, len)| *len < 1000),
            "never the whole archive: {reads:?}"
        );
        // header + root directory in one read, then one read per tile.
        assert_eq!(reads.len(), 3, "{reads:?}");
    }

    #[test]
    fn a_replaced_archive_is_noticed_and_retried() {
        let src = Mem::new(build(&tiles(), &Options::default()));
        let caches = Caches::default();
        let a = Archive::new(&src, &caches);
        block_on(a.header()).unwrap();
        src.etag.set("e2");
        // The cached header carries e1; the precondition fails once, caches are
        // dropped and the retry succeeds against e2.
        let t = block_on(a.get_zxy(0, 0, 0)).unwrap().expect("tile");
        assert_eq!(gunzip(&t.data).unwrap(), b"world");
        assert_eq!(block_on(a.header()).unwrap().etag.as_deref(), Some("e2"));
    }

    #[test]
    fn bad_archives_are_errors_not_panics() {
        let caches = Caches::default();
        let src = Mem::new(vec![0u8; 200]);
        let a = Archive::new(&src, &caches);
        assert!(matches!(block_on(a.header()), Err(Error::Format(m)) if m.contains("magic")));
        let mut bytes = build(&tiles(), &Options::default());
        bytes[7] = 2;
        let caches = Caches::default();
        let src = Mem::new(bytes);
        let a = Archive::new(&src, &caches);
        assert!(matches!(block_on(a.header()), Err(Error::Format(m)) if m.contains("v3")));
        assert!(parse_directory(&[0xff]).is_err());
        assert!(parse_directory(&[5]).is_err());
    }

    #[test]
    fn metadata_and_encodings() {
        let src = Mem::new(build(&tiles(), &Options::default()));
        let caches = Caches::default();
        let a = Archive::new(&src, &caches);
        let h = block_on(a.header()).unwrap();
        let meta = block_on(a.metadata(&h)).unwrap().unwrap();
        assert_eq!(meta["vector_layers"][0]["id"], "water");
        assert_eq!(tile_encoding(&h), Ok(Some("gzip")));
        let mut h2 = h.clone();
        h2.tile_compression = Compression::Zstd;
        assert!(tile_encoding(&h2).is_err());
        h2.tile_compression = Compression::None;
        assert_eq!(tile_encoding(&h2), Ok(None));
        assert!(decode_metadata(b"[1]", Compression::None).is_none());
        assert!(decode_metadata(b"not json", Compression::None).is_none());
        assert!(decode_metadata(b"{}", Compression::Brotli).is_none());
    }

    #[test]
    fn find_tile_follows_runs() {
        let dir = vec![
            Entry {
                tile_id: 5,
                offset: 0,
                length: 10,
                run_length: 3,
            },
            Entry {
                tile_id: 20,
                offset: 10,
                length: 5,
                run_length: 0,
            },
        ];
        assert_eq!(find_tile(&dir, 6).unwrap().tile_id, 5);
        assert!(find_tile(&dir, 8).is_none());
        assert_eq!(
            find_tile(&dir, 25).unwrap().tile_id,
            20,
            "a leaf pointer covers the rest"
        );
        assert!(find_tile(&dir, 1).is_none());
        assert!(find_tile(&[], 1).is_none());
    }
}
