//! Errors the handlers raise and how the app turns them into responses
//! (`app.onError` in the TypeScript Worker).

use maps_core::pmtiles::Error as Pm;

/// A failure inside a handler.
#[derive(Debug)]
pub enum Fault {
    /// The archive object is absent from the bucket: `503 archive_unavailable`.
    ArchiveMissing(String),
    /// A compression the edge cannot pass through: `500 unsupported_tile_compression`.
    UnsupportedCompression(String),
    /// Anything else: `500 internal_error`.
    Other(String),
}

impl From<Pm> for Fault {
    fn from(e: Pm) -> Self {
        match e {
            Pm::Missing(k) => Self::ArchiveMissing(format!("archive not found: {k}")),
            other => Self::Other(other.to_string()),
        }
    }
}

impl From<worker::Error> for Fault {
    fn from(e: worker::Error) -> Self {
        Self::Other(e.to_string())
    }
}

/// A handler's result.
pub type R<T> = Result<T, Fault>;
