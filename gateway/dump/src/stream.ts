import { jsonByteChunks } from '@floway-dev/protocols/common';

const STREAM_CHUNK_SIZE = 64 * 1024;

// CompressionStream / DecompressionStream declare `BufferSource` on their
// writable side (narrower than `Uint8Array<ArrayBufferLike>` in lib.dom),
// while both Node and Workers accept any Uint8Array view directly without copy.
export const createGzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new CompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

export const createGunzipTransform = (): ReadableWritablePair<Uint8Array, Uint8Array> =>
  new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>;

// Plain ReadableStream sources avoid `Blob.prototype.stream()`, which retains
// native backing buffers in Node's BaseObjectList.
// https://github.com/nodejs/node/issues/63574
// https://github.com/nodejs/node/issues/64105
export const bytesToStream = (bytes: Uint8Array): ReadableStream<Uint8Array> => {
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

export const chunksToStream = (chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> => {
  let index = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      while (index < chunks.length) {
        const chunk = chunks[index]!;
        index += 1;
        if (chunk.byteLength > 0) {
          controller.enqueue(chunk);
          return;
        }
      }
      controller.close();
    },
  }, { highWaterMark: 0 });
};

export const jsonToStream = (value: unknown): ReadableStream<Uint8Array> => {
  const iterator = jsonByteChunks(value);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      for (;;) {
        const step = iterator.next();
        if (step.done) {
          controller.close();
          return;
        }
        if (step.value.byteLength > 0) {
          controller.enqueue(step.value);
          return;
        }
      }
    },
    cancel() {
      iterator.return(undefined);
    },
  }, { highWaterMark: 0 });
};

export const readStreamBytes = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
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
    try {
      await reader.cancel(error);
    } catch {
      // Preserve the causal stream error.
    }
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

export const readStreamText = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) {
        text += decoder.decode(value, { stream: true });
      }
    }
    text += decoder.decode();
    return text;
  } catch (error) {
    try {
      await reader.cancel(error);
    } catch {
      // Preserve the causal stream error.
    }
    throw error;
  } finally {
    reader.releaseLock();
  }
};
