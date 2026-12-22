import type { Store, UploadedPart, Upstream } from "./extract";

/** Range reads over HTTP; every answer must come from the same file. */
export class HttpUpstream implements Upstream {
  readonly url: string;
  /** The file's ETag when the extract began; a change means a new file. */
  readonly etag: string | null;
  constructor(url: string, etag: string | null) {
    this.url = url;
    this.etag = etag;
  }

  async read(offset: number, length: number): Promise<Uint8Array> {
    const res = await fetch(this.url, {
      headers: { Range: `bytes=${offset}-${offset + length - 1}` },
    });
    if (res.status !== 206) {
      await res.body?.cancel();
      throw new Error(`range read answered ${res.status}`);
    }
    const etag = res.headers.get("ETag");
    if (this.etag && etag && strip(etag) !== strip(this.etag)) {
      await res.body?.cancel();
      throw new SourceChangedError(`${this.url} changed while it was read`);
    }
    return new Uint8Array(await res.arrayBuffer());
  }
}

export class SourceChangedError extends Error {}

const strip = (etag: string): string =>
  etag.replace(/^W\//, "").replace(/"/g, "");

/** The R2 binding as the extract's Store. */
export class R2Store implements Store {
  readonly bucket: R2Bucket;
  constructor(bucket: R2Bucket) {
    this.bucket = bucket;
  }

  async get(
    key: string,
    offset?: number,
    length?: number,
  ): Promise<Uint8Array | null> {
    const object = await this.bucket.get(
      key,
      offset === undefined ? undefined : { range: { offset, length: length! } },
    );
    if (!object) return null;
    return new Uint8Array(await (object as R2ObjectBody).arrayBuffer());
  }

  async put(key: string, bytes: Uint8Array): Promise<void> {
    await this.bucket.put(key, bytes);
  }

  async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    bytes: Uint8Array,
  ): Promise<UploadedPart> {
    const part = await this.bucket
      .resumeMultipartUpload(key, uploadId)
      .uploadPart(partNumber, bytes);
    return { partNumber: part.partNumber, etag: part.etag };
  }

  async createUpload(key: string): Promise<string> {
    const upload = await this.bucket.createMultipartUpload(key, {
      httpMetadata: { contentType: "application/vnd.pmtiles" },
    });
    return upload.uploadId;
  }

  async completeUpload(
    key: string,
    uploadId: string,
    parts: UploadedPart[],
  ): Promise<void> {
    const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
    await this.bucket.resumeMultipartUpload(key, uploadId).complete(sorted);
  }

  /** Keys and upload times under a prefix. */
  async list(
    prefix: string,
  ): Promise<Array<{ key: string; uploaded: number; size: number }>> {
    const out: Array<{ key: string; uploaded: number; size: number }> = [];
    let cursor: string | undefined;
    do {
      const page = await this.bucket.list({ prefix, cursor, limit: 1000 });
      for (const o of page.objects) {
        out.push({ key: o.key, uploaded: o.uploaded.getTime(), size: o.size });
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return out;
  }

  async deleteAll(keys: string[]): Promise<void> {
    for (let i = 0; i < keys.length; i += 1000) {
      await this.bucket.delete(keys.slice(i, i + 1000));
    }
  }
}
