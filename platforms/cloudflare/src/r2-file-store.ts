import {
  validateFileStoreByteRange,
  type FileStore,
  type FileStoreByteRange,
} from '@floway-dev/platform';

export interface R2ObjectBodyLike {
  readonly body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2UploadedPartLike {
  readonly partNumber: number;
  readonly etag: string;
}

export interface R2MultipartUploadLike {
  uploadPart(
    partNumber: number,
    value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob,
  ): Promise<R2UploadedPartLike>;
  complete(uploadedParts: R2UploadedPartLike[]): Promise<unknown>;
  abort(): Promise<void>;
}

export interface R2RangeLike {
  readonly offset: number;
  readonly length: number;
}

export interface R2GetOptionsLike {
  readonly range?: R2RangeLike;
}

export interface R2BucketLike {
  put(key: string, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null): Promise<unknown>;
  get(key: string, options?: R2GetOptionsLike): Promise<R2ObjectBodyLike | null>;
  delete(keys: string | string[]): Promise<void>;
  createMultipartUpload(key: string): Promise<R2MultipartUploadLike>;
}

// R2 caps both `list` and `delete` at 1000 keys per call.
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#list
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#delete
const R2_BATCH_LIMIT = 1000;

// Cloudflare R2 requires every multipart part except the final part to share
// one uniform size of at least 5 MiB.
// https://developers.cloudflare.com/r2/api/workers/workers-api-reference/#r2multipartupload-definition
// https://developers.cloudflare.com/r2/objects/multipart-objects/#part-size-limits
const R2_MULTIPART_PART_SIZE = 5 * 1024 * 1024;

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

export class R2FileStore implements FileStore {
  constructor(private readonly bucket: R2BucketLike) {}

  async put(key: string, body: Uint8Array): Promise<void> {
    await this.bucket.put(key, body);
  }

  async putStream(key: string, body: ReadableStream<Uint8Array>): Promise<void> {
    const reader = body.getReader();
    let pendingChunks: Uint8Array[] = [];
    let pendingBytes = 0;
    let multipart: R2MultipartUploadLike | null = null;
    const uploadedParts: R2UploadedPartLike[] = [];

    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!(value instanceof Uint8Array)) {
          throw new TypeError('R2FileStore: putStream yielded a non-Uint8Array chunk');
        }
        if (value.byteLength === 0) continue;

        let offset = 0;
        while (pendingBytes + (value.byteLength - offset) > R2_MULTIPART_PART_SIZE) {
          let part: Uint8Array;
          if (pendingBytes === 0) {
            part = value.subarray(offset, offset + R2_MULTIPART_PART_SIZE);
            offset += R2_MULTIPART_PART_SIZE;
          } else {
            part = new Uint8Array(R2_MULTIPART_PART_SIZE);
            let writeOffset = 0;
            for (const chunk of pendingChunks) {
              part.set(chunk, writeOffset);
              writeOffset += chunk.byteLength;
            }
            const needed = R2_MULTIPART_PART_SIZE - writeOffset;
            if (needed > 0) {
              part.set(value.subarray(offset, offset + needed), writeOffset);
              offset += needed;
            }
            pendingChunks = [];
            pendingBytes = 0;
          }
          multipart ??= await this.bucket.createMultipartUpload(key);
          uploadedParts.push(await multipart.uploadPart(uploadedParts.length + 1, part));
        }

        if (offset < value.byteLength) {
          const rest = offset === 0 ? value : value.slice(offset);
          pendingChunks.push(rest);
          pendingBytes += rest.byteLength;
        }
      }

      if (multipart === null) {
        await this.bucket.put(key, concatChunks(pendingChunks, pendingBytes));
      } else {
        if (pendingBytes > 0) {
          uploadedParts.push(
            await multipart.uploadPart(uploadedParts.length + 1, concatChunks(pendingChunks, pendingBytes)),
          );
        }
        await multipart.complete(uploadedParts);
      }
    } catch (error) {
      try {
        await reader.cancel(error);
      } catch {
        // Preserve the causal upload or stream error.
      }
      if (multipart !== null) {
        try {
          await multipart.abort();
        } catch {
          // Preserve the causal upload or stream error.
        }
      }
      throw error;
    } finally {
      reader.releaseLock();
    }
  }

  async get(key: string, range?: FileStoreByteRange): Promise<Uint8Array | null> {
    if (range === undefined) {
      const object = await this.bucket.get(key);
      return object ? new Uint8Array(await object.arrayBuffer()) : null;
    }
    const valid = validateFileStoreByteRange(range);
    if (valid.length === 0) {
      const probe = await this.bucket.get(key, { range: { offset: 0, length: 1 } });
      if (probe === null) return null;
      await probe.body.cancel().catch(() => {});
      return new Uint8Array(0);
    }
    const object = await this.bucket.get(key, { range: { offset: valid.offset, length: valid.length } });
    return object ? new Uint8Array(await object.arrayBuffer()) : null;
  }

  async getStream(key: string, range?: FileStoreByteRange): Promise<ReadableStream<Uint8Array> | null> {
    if (range === undefined) {
      const object = await this.bucket.get(key);
      return object ? object.body : null;
    }
    const valid = validateFileStoreByteRange(range);
    if (valid.length === 0) {
      const probe = await this.bucket.get(key, { range: { offset: 0, length: 1 } });
      if (probe === null) return null;
      await probe.body.cancel().catch(() => {});
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.close();
        },
      });
    }
    const object = await this.bucket.get(key, { range: { offset: valid.offset, length: valid.length } });
    return object ? object.body : null;
  }

  async deleteKeys(keys: readonly string[]): Promise<void> {
    for (let index = 0; index < keys.length; index += R2_BATCH_LIMIT) {
      await this.bucket.delete(keys.slice(index, index + R2_BATCH_LIMIT));
    }
  }
}
