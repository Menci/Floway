import {
  DEFAULT_DUMP_SPILL_THRESHOLD_BYTES,
  type DumpBodyWriter,
  type DumpSpillSession,
} from './store-contract.ts';
import { createBodyEncodingTracker, detectBytesEncoding } from './wire.ts';
import type { DumpBlobBody, DumpBody, DumpRequestBody } from '@floway-dev/gateway-contracts';

const SLICE_BYTES = 64 * 1024;
const EMPTY_BYTES = new Uint8Array(0);

export interface RequestSpillTarget {
  readonly fileKey: string;
  readonly start: (rawStream: ReadableStream<Uint8Array>) => Promise<void>;
}

export interface BlobSpillTarget {
  readonly fileKey: string;
  readonly blobIndex: number;
  readonly start: (rawStream: ReadableStream<Uint8Array>) => Promise<void>;
}

const concatChunks = (chunks: readonly Uint8Array[], totalBytes: number): Uint8Array => {
  if (totalBytes === 0) return EMPTY_BYTES;
  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

interface ActiveSpillSink<TTarget> {
  readonly target: TTarget;
  readonly writer: WritableStreamDefaultWriter<Uint8Array>;
  readonly done: Promise<void>;
}

const createSpillableBodyWriter = <
  TTarget extends { readonly start: (rawStream: ReadableStream<Uint8Array>) => Promise<void> },
  TBody,
>(options: {
  readonly contentType: string;
  readonly spillThresholdBytes: number;
  readonly allocateSpill: (() => TTarget) | null;
  readonly buildBytes: (bytes: Uint8Array, encoding: DumpBody['encoding']) => TBody;
  readonly buildSpilled: (target: TTarget, byteLength: number, encoding: DumpBody['encoding']) => TBody;
}): DumpBodyWriter<TBody> => {
  const { contentType, spillThresholdBytes, allocateSpill, buildBytes, buildSpilled } = options;
  const encodingTracker = createBodyEncodingTracker(contentType);
  const chunks: Uint8Array[] = [];
  let byteLength = 0;
  let spillSink: ActiveSpillSink<TTarget> | null = null;
  let finished = false;
  let aborted = false;

  const releaseSink = async (action: 'close' | 'abort', reason?: unknown): Promise<void> => {
    const active = spillSink;
    if (active === null) return;
    spillSink = null;
    try {
      if (action === 'close') {
        await active.writer.close();
      } else {
        await active.writer.abort(reason).catch(() => {});
      }
    } finally {
      active.writer.releaseLock();
    }
    if (action === 'close') {
      await active.done;
    } else {
      await active.done.catch(() => {});
    }
  };

  return {
    async write(chunk: Uint8Array): Promise<void> {
      if (aborted || finished || chunk.byteLength === 0) return;
      byteLength += chunk.byteLength;
      encodingTracker.push(chunk);
      if (spillSink !== null) {
        await spillSink.writer.write(chunk);
        return;
      }
      chunks.push(chunk);
      if (allocateSpill !== null && byteLength >= spillThresholdBytes) {
        const target = allocateSpill();
        const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(
          undefined,
          { highWaterMark: 1 },
          { highWaterMark: 0 },
        );
        const done = target.start(readable);
        void done.catch(() => {});
        const writer = writable.getWriter();
        spillSink = { target, writer, done };
        const initial = chunks.splice(0);
        for (const existing of initial) {
          await writer.write(existing);
        }
      }
    },

    async finish(): Promise<TBody> {
      finished = true;
      const encoding = encodingTracker.finish();
      if (aborted) {
        chunks.length = 0;
        return buildBytes(EMPTY_BYTES, encoding);
      }
      if (spillSink !== null) {
        const { target } = spillSink;
        await releaseSink('close');
        return buildSpilled(target, byteLength, encoding);
      }
      const bytes = concatChunks(chunks, byteLength);
      chunks.length = 0;
      return buildBytes(bytes, encoding);
    },

    async abort(reason?: unknown): Promise<void> {
      aborted = true;
      chunks.length = 0;
      await releaseSink('abort', reason);
    },
  };
};

const writeAllBytes = async <TBody>(
  writer: DumpBodyWriter<TBody>,
  bytes: Uint8Array,
): Promise<TBody> => {
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += SLICE_BYTES) {
      await writer.write(bytes.subarray(offset, Math.min(offset + SLICE_BYTES, bytes.byteLength)));
    }
    return await writer.finish();
  } catch (error) {
    await writer.abort(error);
    throw error;
  }
};

const writeAllStream = async <TBody>(
  writer: DumpBodyWriter<TBody>,
  stream: ReadableStream<Uint8Array>,
): Promise<TBody> => {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value.byteLength > 0) await writer.write(value);
    }
    return await writer.finish();
  } catch (error) {
    await writer.abort(error);
    await reader.cancel(error).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
};

export const createDumpSpillSession = (options: {
  readonly spillThresholdBytes?: number;
  readonly allocateRequestSpill: (() => RequestSpillTarget) | null;
  readonly allocateBlobSpill: (() => BlobSpillTarget) | null;
  readonly onDiscard?: () => Promise<void>;
}): DumpSpillSession => {
  const spillThresholdBytes = options.spillThresholdBytes ?? DEFAULT_DUMP_SPILL_THRESHOLD_BYTES;

  const createRequestWriter = (contentType: string): DumpBodyWriter<DumpRequestBody> =>
    createSpillableBodyWriter<RequestSpillTarget, DumpRequestBody>({
      contentType,
      spillThresholdBytes,
      allocateSpill: options.allocateRequestSpill,
      buildBytes: (bytes, encoding) => ({ kind: 'bytes', bytes, encoding }),
      buildSpilled: (target, byteLength, encoding) => ({
        kind: 'spilled',
        fileKey: target.fileKey,
        byteLength,
        encoding,
      }),
    });

  const createBlobWriter = (contentType: string): DumpBodyWriter<DumpBlobBody> =>
    createSpillableBodyWriter<BlobSpillTarget, DumpBlobBody>({
      contentType,
      spillThresholdBytes,
      allocateSpill: options.allocateBlobSpill,
      buildBytes: (bytes, encoding) => ({ kind: 'bytes', bytes, encoding }),
      buildSpilled: (target, byteLength, encoding) => ({
        kind: 'spilled',
        fileKey: target.fileKey,
        blobIndex: target.blobIndex,
        byteLength,
        encoding,
      }),
    });

  return {
    createRequestWriter,
    createBlobWriter,

    async captureRequestBytes(bytes: Uint8Array, contentType: string): Promise<DumpRequestBody> {
      if (bytes.byteLength === 0) {
        return { kind: 'bytes', bytes: EMPTY_BYTES, encoding: detectBytesEncoding(EMPTY_BYTES, contentType) };
      }
      return await writeAllBytes(createRequestWriter(contentType), bytes);
    },

    async captureBlobBytes(bytes: Uint8Array, contentType: string): Promise<DumpBlobBody> {
      if (bytes.byteLength === 0) {
        return { kind: 'bytes', bytes: EMPTY_BYTES, encoding: detectBytesEncoding(EMPTY_BYTES, contentType) };
      }
      return await writeAllBytes(createBlobWriter(contentType), bytes);
    },

    async captureBlobStream(stream: ReadableStream<Uint8Array>, contentType: string): Promise<DumpBlobBody> {
      return await writeAllStream(createBlobWriter(contentType), stream);
    },

    async discard(): Promise<void> {
      await options.onDiscard?.();
    },
  };
};

export const createMemoryDumpSpillSession = (): DumpSpillSession =>
  createDumpSpillSession({ allocateRequestSpill: null, allocateBlobSpill: null });
