import { expect, test } from 'vitest';

import { iterableToStream, readChunks, readStreamBytes } from '../src/stream.ts';
import { chooseBodyEncoding, renderBody, renderOpenBody } from '../src/wire.ts';
import type { DumpBody } from '@floway-dev/gateway-contracts';

const streamFrom = (chunks: readonly Uint8Array[]) => (): ReadableStream<Uint8Array> => {
  let i = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i >= chunks.length) { controller.close(); return; }
      controller.enqueue(chunks[i]!);
      i += 1;
    },
  });
};

const collect = async (chunks: AsyncIterable<Uint8Array>): Promise<string> => {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) parts.push(chunk);
  return new TextDecoder().decode(await readStreamBytes(streamFrom(parts)()));
};

const renderOpen = async (bytes: Uint8Array, contentType: string): Promise<DumpBody> =>
  JSON.parse(await collect(renderOpenBody(streamFrom([bytes]), contentType))) as DumpBody;

test('recognizes structured textual suffixes without accepting near matches', async () => {
  const body = new TextEncoder().encode('{"error":"bad"}');
  expect(await chooseBodyEncoding(streamFrom([body]), 'Application/Problem+JSON; charset=utf-8')).toBe('utf8');
  expect(await chooseBodyEncoding(streamFrom([body]), 'application/jsonish')).toBe('base64');
});

// A content-type that claims to be text but carries bytes that do not decode
// as UTF-8 falls through to base64 so the wire never silently corrupts.
test('falls back to base64 when a textual content-type carries non-UTF-8 bytes', async () => {
  const bytes = new Uint8Array([0xFF, 0xFE, 0xFD]);
  expect(await chooseBodyEncoding(streamFrom([bytes]), 'text/plain')).toBe('base64');
  const wire = await renderOpen(bytes, 'text/plain');
  expect(wire.encoding).toBe('base64');
  expect(Array.from(atob(wire.data), c => c.charCodeAt(0))).toEqual([0xFF, 0xFE, 0xFD]);
});

test('rejects a UTF-8 sequence that is cut off at the end of the body', async () => {
  const emoji = new TextEncoder().encode('🌍');
  expect(await chooseBodyEncoding(streamFrom([emoji.subarray(0, 3)]), 'text/plain')).toBe('base64');
});

test('renders the same wire body whatever the chunk boundaries are', async () => {
  const utf8Bytes = new TextEncoder().encode('hello 🌍 "quoted" \\ line\nbreak \u0001 中文');
  const expectedText = JSON.stringify({ encoding: 'utf8', data: new TextDecoder().decode(utf8Bytes) });
  for (const split of [1, 2, 3, 7, utf8Bytes.byteLength]) {
    const chunks: Uint8Array[] = [];
    for (let offset = 0; offset < utf8Bytes.byteLength; offset += split) chunks.push(utf8Bytes.subarray(offset, offset + split));
    expect(await collect(renderBody('utf8', readChunks(streamFrom(chunks)())))).toBe(expectedText);
  }

  // Irregular binary chunks exercise carry bridging and aligned slices.
  const binary = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 31 + 7) & 0xff);
  const expectedBinary = JSON.stringify({ encoding: 'base64', data: Buffer.from(binary).toString('base64') });
  const irregular = [1, 1, 2, 5, 49_152, 49_153, 1, 100_000];
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of irregular) {
    chunks.push(binary.subarray(offset, offset + size));
    offset += size;
  }
  chunks.push(binary.subarray(offset));
  expect(await collect(renderBody('base64', readChunks(streamFrom(chunks)())))).toBe(expectedBinary);
});

test('renders a body larger than one slice in bounded chunks', async () => {
  const big = new TextEncoder().encode(`${'abc"\n'.repeat(60_000)}tail`);
  const sizes: number[] = [];
  for await (const chunk of renderBody('utf8', readChunks(streamFrom([big])()))) sizes.push(chunk.byteLength);
  expect(Math.max(...sizes)).toBeLessThanOrEqual(2 * 48 * 1024 + 64);
  expect(sizes.length).toBeGreaterThan(5);
});

test('cancelling renderOpenBody during chooseBodyEncoding closes the first stream and never opens a second', async () => {
  let openCount = 0;
  let openHandles = 0;
  let releaseFirstChunk!: () => void;
  const firstChunkPaused = new Promise<void>(resolve => { releaseFirstChunk = resolve; });
  let firstReadEntered!: () => void;
  const onFirstRead = new Promise<void>(resolve => { firstReadEntered = resolve; });

  const open = (): ReadableStream<Uint8Array> => {
    openCount += 1;
    openHandles += 1;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      openHandles -= 1;
    };
    let pulled = false;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (!pulled) {
          pulled = true;
          firstReadEntered();
          await firstChunkPaused;
          controller.enqueue(new TextEncoder().encode('hello'));
          return;
        }
        close();
        controller.close();
      },
      cancel() {
        close();
      },
    });
  };

  const wire = iterableToStream(signal => renderOpenBody(open, 'application/json', signal));
  const reader = wire.getReader();
  const readPromise = reader.read();
  await onFirstRead;

  const cancelPromise = reader.cancel('record switched');
  releaseFirstChunk();
  await Promise.all([readPromise, cancelPromise]);
  reader.releaseLock();

  expect(openCount).toBe(1);
  expect(openHandles).toBe(0);
});

test('returning renderOpenBody on its opening prefix yield never opens the second stream', async () => {
  let openCount = 0;
  let openHandles = 0;
  const payload = new TextEncoder().encode('{"ok":true}');

  const open = (): ReadableStream<Uint8Array> => {
    openCount += 1;
    openHandles += 1;
    let closed = false;
    let sent = false;
    const close = () => {
      if (closed) return;
      closed = true;
      openHandles -= 1;
    };
    return new ReadableStream<Uint8Array>({
      pull(controller) {
        if (!sent) {
          sent = true;
          controller.enqueue(payload);
          return;
        }
        close();
        controller.close();
      },
      cancel() {
        close();
      },
    });
  };

  const gen = renderOpenBody(open, 'application/json');
  const first = await gen.next();
  expect(first.done).toBe(false);
  expect(new TextDecoder().decode(first.value)).toBe('{"encoding":"utf8","data":"');
  await gen.return(undefined);

  expect(openCount).toBe(1);
  expect(openHandles).toBe(0);
});

test('cancelling while an async body open is pending cancels the late-resolving stream', async () => {
  let openHandles = 0;
  let onOpenCalled!: () => void;
  const openCalled = new Promise<void>(resolve => { onOpenCalled = resolve; });
  let resolveOpen!: (stream: ReadableStream<Uint8Array>) => void;
  const open = () => {
    onOpenCalled();
    return new Promise<ReadableStream<Uint8Array>>(resolve => {
      resolveOpen = resolve;
    });
  };

  const wire = iterableToStream(signal => renderOpenBody(open, 'application/octet-stream', signal));
  const reader = wire.getReader();
  // Binary content-type skips chooseBodyEncoding, yields the prefix first, and
  // enters `open()` on the second read.
  const prefix = await reader.read();
  expect(prefix.done).toBe(false);

  const pendingRead = reader.read();
  await openCalled;
  const cancelPromise = reader.cancel('aborted mid-open');

  openHandles += 1;
  let closed = false;
  resolveOpen(new ReadableStream<Uint8Array>({
    cancel() {
      if (!closed) {
        closed = true;
        openHandles -= 1;
      }
    },
  }));

  await Promise.all([pendingRead, cancelPromise]);
  reader.releaseLock();
  expect(openHandles).toBe(0);
});
