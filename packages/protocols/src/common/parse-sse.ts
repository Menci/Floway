import { createParser } from 'eventsource-parser';

import { type SseReadableFrame, sseFrame, sseRawFrame } from './sse.ts';
import type { Result } from '@floway-dev/pipeline';

interface ParseSSEStreamOptions {
  signal?: AbortSignal | undefined;
}

const createSseDecoder = () => {
  const decoder = new TextDecoder();
  let pendingFrames: SseReadableFrame[] = [];

  const parser = createParser({
    onEvent: event => {
      // `bare` marks a payload the SSE grammar never claimed — an unframed
      // body some upstreams write for a late error. Forwarding it as a raw
      // frame keeps the framing visible to callers that act on it.
      pendingFrames.push(event.bare === true ? sseRawFrame(event.data) : sseFrame(event.data, event.event));
    },
  });

  const takePendingFrames = (): SseReadableFrame[] => {
    const frames = pendingFrames;
    pendingFrames = [];
    return frames;
  };

  return {
    feed: (chunk: Uint8Array): SseReadableFrame[] => {
      parser.feed(decoder.decode(chunk, { stream: true }));
      return takePendingFrames();
    },
    finish: (): SseReadableFrame[] => {
      const finalChunk = decoder.decode();
      if (finalChunk) parser.feed(finalChunk);
      // Preserve the contract that a final data line is consumable even when
      // its peer closes without writing the terminating blank line.
      parser.feed('\n\n');
      return takePendingFrames();
    },
  };
};

export const parseSseFrames = async function* <TransportError = unknown>(
  body: AsyncIterable<Result<Uint8Array, TransportError>>,
): AsyncGenerator<Result<SseReadableFrame, TransportError>, void, unknown> {
  const sse = createSseDecoder();
  // Pull manually rather than via `for await` so a caller that returns early
  // upon protocol completion neither reads another chunk nor invokes
  // `iterator.return()` on the underlying transport stream.
  const source = body[Symbol.asyncIterator]();
  while (true) {
    const step = await source.next();
    if (step.done) break;
    const chunk = step.value;
    if (!chunk.ok) {
      yield chunk;
      return;
    }
    for (const frame of sse.feed(chunk.value)) yield { ok: true, value: frame };
  }
  for (const frame of sse.finish()) yield { ok: true, value: frame };
};

export const parseSSEStream = async function* (body: ReadableStream<Uint8Array>, options: ParseSSEStreamOptions = {}): AsyncGenerator<SseReadableFrame> {
  const reader = body.getReader();
  const { signal } = options;
  const sse = createSseDecoder();
  let cancelPromise: Promise<void> | undefined;

  const cancelReader = (reason?: unknown): Promise<void> => {
    cancelPromise ??= reader.cancel(reason).catch(() => {});
    return cancelPromise;
  };

  const cancelReaderOnAbort = () => {
    void cancelReader(signal?.reason);
  };

  if (signal?.aborted) {
    await cancelReader(signal.reason);
    return;
  }

  signal?.addEventListener('abort', cancelReaderOnAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) return;
      const { done, value } = await reader.read();
      if (signal?.aborted) return;
      if (done) break;

      yield* sse.feed(value);
    }

    yield* sse.finish();
  } finally {
    signal?.removeEventListener('abort', cancelReaderOnAbort);
    await (cancelPromise ?? reader.cancel());
  }
};
