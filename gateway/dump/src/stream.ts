import { jsonByteChunks } from '@floway-dev/json-shared';

const STREAM_CHUNK_SIZE = 64 * 1024;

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

export const iterableToStream = (
  source: AsyncIterable<Uint8Array> | ((signal: AbortSignal) => AsyncIterable<Uint8Array>),
): ReadableStream<Uint8Array> => {
  const controller = new AbortController();
  const iterable = typeof source === 'function' ? source(controller.signal) : source;
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(streamController) {
      const step = await iterator.next();
      if (step.done) streamController.close();
      else streamController.enqueue(step.value);
    },
    async cancel(reason) {
      controller.abort(reason);
      await iterator.return?.(reason);
    },
  }, { highWaterMark: 0 });
};

export async function* readChunks(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  const onAbort = () => { void reader.cancel().catch(() => {}); };
  if (signal !== undefined) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    for (;;) {
      if (signal?.aborted) return;
      const { value, done } = await reader.read();
      if (done) return;
      if (value.byteLength > 0) yield value;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    // Early return cancels the source; completion makes the cancel a no-op.
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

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
