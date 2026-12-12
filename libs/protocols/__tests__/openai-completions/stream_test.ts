import { test } from 'vitest';

import { decodeSSEFrames, streamErr, streamOk, type StreamResult } from '../../src/common/decode-stream.ts';
import { eventFrame } from '../../src/common/sse.ts';
import {
  decodeOpenAICompletionsStream,
  isOpenAICompletionsErrorEvent,
  openaiCompletionsProtocolFrameToSSEFrame,
  reassembleOpenAICompletionsEvents,
  type OpenAICompletionsStreamEventEx,
} from '../../src/openai-completions/index.ts';
import { collectAsync, formatSseFrames, hangingSseFrames, sseFrame, sseFrames } from '../common/test-utils.ts';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const completionChunk = (text: string, finishReason: string | null = null, extra: Record<string, unknown> = {}) => ({
  id: 'cmpl-1',
  object: 'text_completion' as const,
  created: 1,
  model: 'davinci-002',
  choices: [{ index: 0, text, finish_reason: finishReason }],
  ...extra,
});

test('decodeOpenAICompletionsStream completes immediately on [DONE] without waiting for transport EOF', async () => {
  const first = completionChunk('hello');
  const second = completionChunk(' world', 'stop');

  const items = await collectAsync(decodeOpenAICompletionsStream(hangingSseFrames(formatSseFrames(
    sseFrame(JSON.stringify(first)),
    sseFrame(JSON.stringify(second)),
    sseFrame('[DONE]'),
  ))));

  assertEquals(items, [streamOk(first), streamOk(second)]);
});

test('decodeOpenAICompletionsStream emits wire error payloads as typed Ok events without waiting for EOF and ignores null or empty errors', async () => {
  const objectError = { error: { code: 'vendor_failure', message: 'upstream completion failed' } };
  const objectItems = await collectAsync(decodeOpenAICompletionsStream(hangingSseFrames(formatSseFrames(
    sseFrame(JSON.stringify(objectError)),
  ))));
  assertEquals(objectItems, [streamOk(objectError)]);
  assertEquals(objectItems[0]?.ok === true && isOpenAICompletionsErrorEvent(objectItems[0].value), true);

  const stringError = { error: 'rate limit' };
  const stringItems = await collectAsync(decodeOpenAICompletionsStream(hangingSseFrames(formatSseFrames(
    sseFrame(JSON.stringify(stringError)),
  ))));
  assertEquals(stringItems, [streamOk(stringError)]);
  assertEquals(stringItems[0]?.ok === true && isOpenAICompletionsErrorEvent(stringItems[0].value), true);

  const narrowedError: OpenAICompletionsStreamEventEx = objectError;
  assertEquals(openaiCompletionsProtocolFrameToSSEFrame(eventFrame(narrowedError)), sseFrame(JSON.stringify(objectError)));
  await assertRejects(
    async () => await reassembleOpenAICompletionsEvents((async function* () {
      yield narrowedError;
    })()),
    Error,
    'upstream completion failed',
  );

  const nullError = completionChunk('ok', null, { error: null });
  const emptyError = completionChunk('!', 'stop', { error: '' });
  assertEquals(
    await collectAsync(decodeOpenAICompletionsStream(sseFrames(formatSseFrames(
      sseFrame(JSON.stringify(nullError)),
      sseFrame(JSON.stringify(emptyError)),
      sseFrame('[DONE]'),
    )))),
    [streamOk(nullError), streamOk(emptyError)],
  );
});

test('decodeOpenAICompletionsStream rejects premature EOF without [DONE] and handles malformed JSON, transport Err, and abort-first', async () => {
  const partial = completionChunk('partial');

  assertEquals(
    await collectAsync(decodeOpenAICompletionsStream(sseFrames(formatSseFrames(sseFrame(JSON.stringify(partial)))))),
    [
      streamOk(partial),
      streamErr({ kind: 'incomplete', message: 'OpenAI Completions stream ended without a [DONE] sentinel.' }),
    ],
  );

  const malformed = await collectAsync(decodeOpenAICompletionsStream(sseFrames(formatSseFrames(
    sseFrame(JSON.stringify(partial)),
    sseFrame('{bad'),
    sseFrame('[DONE]'),
  ))));
  assertEquals(malformed.length, 2);
  assertEquals(malformed[0], streamOk(partial));
  assertEquals(malformed[1]?.ok === false && malformed[1].error.kind === 'parse', true);

  const transportError = new Error('read failed');
  assertEquals(
    await collectAsync(decodeOpenAICompletionsStream(sseFrames(
      formatSseFrames(sseFrame(JSON.stringify(partial))),
      streamErr(transportError),
      formatSseFrames(sseFrame('[DONE]')),
    ))),
    [streamOk(partial), streamErr({ kind: 'transport', error: transportError })],
  );

  const abortOnTransport = new AbortController();
  const abortedTransportSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(partial)))));
    abortOnTransport.abort('cancelled');
    yield streamErr(new Error('socket reset'));
  })();
  assertEquals(
    await collectAsync(decodeOpenAICompletionsStream(decodeSSEFrames(abortedTransportSource), { signal: abortOnTransport.signal })),
    [streamOk(partial), streamErr({ kind: 'aborted', reason: 'cancelled' })],
  );

  const abortOnPrematureEof = new AbortController();
  const abortedEofSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(partial)))));
    abortOnPrematureEof.abort('stopped');
  })();
  assertEquals(
    await collectAsync(decodeOpenAICompletionsStream(decodeSSEFrames(abortedEofSource), { signal: abortOnPrematureEof.signal })),
    [streamOk(partial), streamErr({ kind: 'aborted', reason: 'stopped' })],
  );

  const abortAfterDone = new AbortController();
  const completedSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(partial)), sseFrame('[DONE]'))));
    abortAfterDone.abort('late');
    yield streamErr(new Error('late reset'));
  })();
  assertEquals(
    await collectAsync(decodeOpenAICompletionsStream(decodeSSEFrames(completedSource), { signal: abortAfterDone.signal })),
    [streamOk(partial)],
  );
});
