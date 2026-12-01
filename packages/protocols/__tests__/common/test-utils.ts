import type { ProtocolByteStream } from '../../src/common/decode-sse-events.ts';
import { sseFrame, type SseFrame } from '../../src/common/sse.ts';
import type { Result } from '@floway-dev/pipeline';

const encoder = new TextEncoder();

const formatSseFrames = (...frames: SseFrame[]): string =>
  frames.map(frame => `${frame.event ? `event: ${frame.event}\n` : ''}data: ${frame.data}\n\n`).join('');

export const encodeSseFrames = (...frames: SseFrame[]): Uint8Array =>
  encoder.encode(formatSseFrames(...frames));

export const sseFrameBody = (...frames: SseFrame[]): ReadableStream<Uint8Array> =>
  new Response(formatSseFrames(...frames)).body!;

export const textByteStream = (...chunks: string[]): ProtocolByteStream<never> => (async function* () {
  for (const chunk of chunks) yield { ok: true, value: encoder.encode(chunk) };
})();

export const sseByteStream = (...frames: SseFrame[]): ProtocolByteStream<never> => (async function* () {
  for (const frame of frames) yield { ok: true, value: encodeSseFrames(frame) };
})();

export const resultByteStream = <E>(items: readonly Result<Uint8Array, E>[]): ProtocolByteStream<E> => (async function* () {
  for (const item of items) yield item;
})();

export const hangingAfterByteStream = (
  initial: Uint8Array,
): { stream: ProtocolByteStream<never>; pulls: () => number; returned: () => boolean } => {
  let pulls = 0;
  let returned = false;
  return {
    pulls: () => pulls,
    returned: () => returned,
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pulls++;
          if (pulls === 1) return Promise.resolve({ done: false, value: { ok: true, value: initial } });
          return new Promise(() => {});
        },
        return: () => {
          returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    },
  };
};

export const errorAfterByteStream = <E>(
  initial: Uint8Array,
  error: E,
): { stream: ProtocolByteStream<E>; pulls: () => number; returned: () => boolean } => {
  let pulls = 0;
  let returned = false;
  return {
    pulls: () => pulls,
    returned: () => returned,
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          pulls++;
          if (pulls === 1) return Promise.resolve({ done: false, value: { ok: true, value: initial } });
          if (pulls === 2) return Promise.resolve({ done: false, value: { ok: false, error } });
          return Promise.resolve({ done: true, value: undefined });
        },
        return: () => {
          returned = true;
          return Promise.resolve({ done: true, value: undefined });
        },
      }),
    },
  };
};

export const collect = async <T>(items: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const item of items) collected.push(item);
  return collected;
};

export { sseFrame };
