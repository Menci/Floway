import { test } from 'vitest';

import { decodeSSEFrames, streamErr, streamOk, type StreamResult } from '../../src/common/decode-stream.ts';
import { eventFrame } from '../../src/common/index.ts';
import { isGeminiGenerateContentErrorEvent } from '../../src/gemini-generate-content/error-event.ts';
import { decodeGeminiGenerateContentStream, parseGeminiGenerateContentStream } from '../../src/gemini-generate-content/stream.ts';
import { collectAsync, formatSseFrames, hangingSseFrames, sseFrame, sseFrames } from '../common/test-utils.ts';
import { assertEquals } from '@floway-dev/test-utils';

const collect = async <T>(events: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
};

test('parseGeminiGenerateContentStream yields a pretty-printed bare error body as one error event', async () => {
  const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }] };
  const error = { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } };
  const body = new Response(`data: ${JSON.stringify(chunk)}\n\n${JSON.stringify(error, null, 2)}\n`).body!;

  assertEquals(await collect(parseGeminiGenerateContentStream(body)), [eventFrame(chunk), eventFrame(error)]);
});

test('decodeGeminiGenerateContentStream decodes bare trailing errors, framed errors, and preserves error: null chunks', async () => {
  const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Hel' }] } }] };
  const error = { error: { code: 500, message: 'Internal error encountered.', status: 'INTERNAL' } };
  const bareItems = await collectAsync(decodeGeminiGenerateContentStream(sseFrames(
    `data: ${JSON.stringify(chunk)}\n\n${JSON.stringify(error, null, 2)}\n`,
  )));
  assertEquals(bareItems, [streamOk(chunk), streamOk(error)]);
  assertEquals(bareItems[1]?.ok === true && isGeminiGenerateContentErrorEvent(bareItems[1].value), true);

  const framedErrorItems = await collectAsync(decodeGeminiGenerateContentStream(hangingSseFrames(
    formatSseFrames(sseFrame(JSON.stringify(chunk)), sseFrame(JSON.stringify(error))),
  )));
  assertEquals(framedErrorItems, [streamOk(chunk), streamOk(error)]);

  const nullErrorChunk = { ...chunk, error: null };
  const finalChunk = { candidates: [{ index: 0, finishReason: 'STOP' }] };
  const nullErrorItems = await collectAsync(decodeGeminiGenerateContentStream(sseFrames(
    formatSseFrames(sseFrame(JSON.stringify(nullErrorChunk)), sseFrame(JSON.stringify(finalChunk))),
  )));
  assertEquals(nullErrorItems, [streamOk(nullErrorChunk), streamOk(finalChunk)]);
  assertEquals(nullErrorItems[0]?.ok === true && isGeminiGenerateContentErrorEvent(nullErrorItems[0].value), false);
});

test('decodeGeminiGenerateContentStream completes immediately on [DONE] without waiting for EOF and handles errors and abort-first', async () => {
  const chunk = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] };
  assertEquals(
    await collectAsync(decodeGeminiGenerateContentStream(hangingSseFrames(
      formatSseFrames(sseFrame(JSON.stringify(chunk)), sseFrame('[DONE]')),
    ))),
    [streamOk(chunk)],
  );

  const malformed = await collectAsync(decodeGeminiGenerateContentStream(sseFrames(
    formatSseFrames(sseFrame(JSON.stringify(chunk)), sseFrame('{broken'), sseFrame(JSON.stringify(chunk))),
  )));
  assertEquals(malformed.length, 2);
  assertEquals(malformed[0], streamOk(chunk));
  assertEquals(malformed[1]?.ok === false && malformed[1].error.kind === 'parse', true);

  const transportError = new Error('stream cut');
  assertEquals(
    await collectAsync(decodeGeminiGenerateContentStream(sseFrames(
      formatSseFrames(sseFrame(JSON.stringify(chunk))),
      streamErr(transportError),
    ))),
    [streamOk(chunk), streamErr({ kind: 'transport', error: transportError })],
  );

  const abortOnTransport = new AbortController();
  const abortedSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(chunk)))));
    abortOnTransport.abort('aborted-by-client');
    yield streamErr(new Error('tcp reset'));
  })();
  assertEquals(
    await collectAsync(decodeGeminiGenerateContentStream(decodeSSEFrames(abortedSource), { signal: abortOnTransport.signal })),
    [streamOk(chunk), streamErr({ kind: 'aborted', reason: 'aborted-by-client' })],
  );

  const abortAfterDone = new AbortController();
  const completedBeforeAbort = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(chunk)))));
    abortAfterDone.abort('post-eof');
  })();
  assertEquals(
    await collectAsync(decodeGeminiGenerateContentStream(decodeSSEFrames(completedBeforeAbort), { signal: abortAfterDone.signal })),
    [streamOk(chunk)],
  );
});
