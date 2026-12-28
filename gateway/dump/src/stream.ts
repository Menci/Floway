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

export const iterableToStream = (
  source: AsyncIterable<Uint8Array> | ((signal: AbortSignal) => AsyncIterable<Uint8Array>),
  onCancel?: () => void | Promise<void>,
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
      try {
        await iterator.return?.(reason);
      } finally {
        await onCancel?.();
      }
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

// Forward-only reader over a byte stream made of one newline-terminated line
// followed by sections of a length known from that line.
export class FramedByteReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private pending: Uint8Array = new Uint8Array(0);
  private cancelPromise: Promise<void> | null = null;

  constructor(stream: ReadableStream<Uint8Array>) {
    this.reader = stream.getReader();
  }

  async readLine(): Promise<Uint8Array> {
    const parts: Uint8Array[] = [];
    for (;;) {
      const newline = this.pending.indexOf(0x0a);
      if (newline >= 0) {
        parts.push(this.pending.subarray(0, newline));
        this.pending = this.pending.subarray(newline + 1);
        break;
      }
      parts.push(this.pending);
      this.pending = await this.next();
    }
    return concatBytes(parts);
  }

  async* take(length: number): AsyncGenerator<Uint8Array> {
    let remaining = length;
    while (remaining > 0) {
      if (this.pending.byteLength === 0) this.pending = await this.next();
      const size = Math.min(remaining, this.pending.byteLength);
      yield this.pending.subarray(0, size);
      this.pending = this.pending.subarray(size);
      remaining -= size;
    }
  }

  cancel(): Promise<void> {
    this.cancelPromise ??= this.reader.cancel().catch(() => {}).finally(() => {
      this.reader.releaseLock();
    });
    return this.cancelPromise;
  }

  private async next(): Promise<Uint8Array> {
    const { value, done } = await this.reader.read();
    if (done) throw new Error('dump capture frame is truncated');
    return value;
  }
}

const concatBytes = (parts: readonly Uint8Array[]): Uint8Array => {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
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
