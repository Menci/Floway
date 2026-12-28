// gzip helpers built on the web-standard compression streams, so the same code
// runs on both deployment targets.

// CompressionStream / DecompressionStream declare `BufferSource` on their
// writable side (narrower than `Uint8Array<ArrayBufferLike>` in lib.dom),
// while both Node and Workers accept any Uint8Array view directly without copy.
export const createGzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

export const createGunzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

// Stream bounded slices directly via `ReadableStream` rather than
// `new Blob([bytes]).stream()` (which retains native backing buffers in Node's
// BaseObjectList) or enqueueing the full buffer in one chunk (which forces
// `CompressionStream` / `DecompressionStream` to allocate multi-megabyte
// staging buffers).
// https://github.com/nodejs/node/issues/63574
// https://github.com/nodejs/node/issues/64105
const STREAM_CHUNK_SIZE = 64 * 1024;

const bytesStream = (bytes: Uint8Array): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK_SIZE, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  }, { highWaterMark: 0 });
};

const collect = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        chunks.push(value);
        totalBytes += value.byteLength;
      }
    }
  } catch (error) {
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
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

export const gzipBytes = async (bytes: Uint8Array): Promise<Uint8Array> =>
  await collect(bytesStream(bytes).pipeThrough(createGzipTransform()));

export const gunzipBytes = async (bytes: Uint8Array): Promise<Uint8Array> =>
  await collect(bytesStream(bytes).pipeThrough(createGunzipTransform()));
