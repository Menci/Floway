import { describe, expect, test } from 'vitest';

import type { FileStore } from '../src/file-store.ts';
import { sha256Hex } from '../src/sha256.ts';
import {
  openVerifiedBlobStream,
  VerifiedBlobError,
  verifyBlobStream,
  type VerifiedBlobDescriptor,
} from '../src/verified-blob.ts';

const chunkedStream = (
  bytes: Uint8Array,
  chunkSize: number,
  onCancel?: (reason: unknown) => void,
): ReadableStream<Uint8Array> => {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  }, { highWaterMark: 0 });
};

const readAll = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      total += step.value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
};

describe('verified-blob', () => {
  test('openVerifiedBlobStream streams matching bytes intact across chunks', async () => {
    const payload = new Uint8Array(256);
    for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 17) & 0xff;
    const descriptor: VerifiedBlobDescriptor = {
      fileKey: 'blobs/good.bin',
      rawByteLength: payload.byteLength,
      sha256: await sha256Hex(payload),
    };
    const store: Pick<FileStore, 'getStream'> = {
      getStream: async key => key === descriptor.fileKey ? chunkedStream(payload, 31) : null,
    };

    const result = await readAll(await openVerifiedBlobStream(store, descriptor));
    expect([...result]).toEqual([...payload]);
  });

  test('rejects missing blobs, open failures, read errors, non-Uint8Array chunks, size mismatches, and hash mismatches', async () => {
    const payload = new TextEncoder().encode('hello verified blob');
    const descriptor: VerifiedBlobDescriptor = {
      fileKey: 'blobs/item.bin',
      rawByteLength: payload.byteLength,
      sha256: await sha256Hex(payload),
    };

    await expect(openVerifiedBlobStream({ getStream: async () => null }, descriptor)).rejects.toMatchObject({
      name: 'VerifiedBlobError',
      code: 'missing',
      fileKey: descriptor.fileKey,
    });

    const openCause = new Error('R2 timeout');
    const openErr = await openVerifiedBlobStream({
      getStream: async () => { throw openCause; },
    }, descriptor).catch((error: unknown) => error);
    expect(openErr).toBeInstanceOf(VerifiedBlobError);
    expect((openErr as VerifiedBlobError).code).toBe('open-failed');
    expect((openErr as VerifiedBlobError).cause).toBe(openCause);

    const readCause = new Error('disk EIO');
    const readErr = await readAll(verifyBlobStream(new ReadableStream<Uint8Array>({
      pull() { throw readCause; },
    }), descriptor)).catch((error: unknown) => error);
    expect(readErr).toBeInstanceOf(VerifiedBlobError);
    expect((readErr as VerifiedBlobError).code).toBe('read-failed');
    expect((readErr as VerifiedBlobError).cause).toBe(readCause);

    const nonBytesStream = new ReadableStream<unknown>({
      start(controller) {
        controller.enqueue('not-bytes');
        controller.close();
      },
    }) as ReadableStream<Uint8Array>;
    await expect(readAll(verifyBlobStream(nonBytesStream, descriptor))).rejects.toMatchObject({
      code: 'invalid-chunk',
    });

    await expect(readAll(verifyBlobStream(chunkedStream(payload.subarray(0, 5), 2), descriptor))).rejects.toMatchObject({
      code: 'size-mismatch',
    });

    const oversized = new Uint8Array([...payload, 0]);
    await expect(readAll(verifyBlobStream(chunkedStream(oversized, 4), descriptor))).rejects.toMatchObject({
      code: 'size-mismatch',
    });

    const tampered = payload.slice();
    tampered[0] ^= 0xff;
    await expect(readAll(verifyBlobStream(chunkedStream(tampered, 4), descriptor))).rejects.toMatchObject({
      code: 'hash-mismatch',
    });
  });

  test('propagates cancellation reason to the underlying stream without throwing size mismatch', async () => {
    const payload = new Uint8Array(64).fill(3);
    const descriptor: VerifiedBlobDescriptor = {
      fileKey: 'blobs/cancel.bin',
      rawByteLength: payload.byteLength,
      sha256: await sha256Hex(payload),
    };
    let cancelReason: unknown;
    const verified = verifyBlobStream(chunkedStream(payload, 8, reason => { cancelReason = reason; }), descriptor);
    const reader = verified.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    await reader.cancel('client-stop');
    reader.releaseLock();
    expect(cancelReason).toBe('client-stop');
  });
});
