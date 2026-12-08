import { decodeSSEFrames, streamOk, type StreamResult } from '../../src/common/decode-stream.ts';
import { sseFrame, type SseFrame, type SseReadableFrame } from '../../src/common/sse.ts';

const encoder = new TextEncoder();

export const formatSseFrames = (...frames: SseFrame[]): string =>
  frames.map(f => `${f.event ? `event: ${f.event}\n` : ''}data: ${f.data}\n\n`).join('');

// Keep these fixtures package-private rather than adding them to the public
// `./common` export.
export const sseFrameBody = (...frames: SseFrame[]): ReadableStream<Uint8Array> =>
  new Response(formatSseFrames(...frames)).body!;

export const byteChunks = <TTransport = Error>(
  ...items: (string | Uint8Array | StreamResult<Uint8Array, TTransport>)[]
): AsyncGenerator<StreamResult<Uint8Array, TTransport>, void, void> => (async function* () {
  for (const item of items) {
    if (typeof item === 'string') yield streamOk(encoder.encode(item));
    else if (item instanceof Uint8Array) yield streamOk(item);
    else yield item;
  }
})();

export const hangingByteChunks = <TTransport = Error>(
  ...items: (string | Uint8Array | StreamResult<Uint8Array, TTransport>)[]
): AsyncGenerator<StreamResult<Uint8Array, TTransport>, void, void> => (async function* () {
  yield* byteChunks(...items);
  await new Promise<never>(() => {});
})();

export const sseFrames = <TTransport = Error>(
  ...items: (string | Uint8Array | StreamResult<Uint8Array, TTransport>)[]
): AsyncGenerator<StreamResult<SseReadableFrame, TTransport>, void, void> =>
  decodeSSEFrames(byteChunks(...items));

export const hangingSseFrames = <TTransport = Error>(
  ...items: (string | Uint8Array | StreamResult<Uint8Array, TTransport>)[]
): AsyncGenerator<StreamResult<SseReadableFrame, TTransport>, void, void> =>
  decodeSSEFrames(hangingByteChunks(...items));

export const collectAsync = async <T>(source: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const item of source) collected.push(item);
  return collected;
};

export { sseFrame };
