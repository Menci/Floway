import { test } from 'vitest';

import { decodeSSEFrames, streamErr, streamOk, type StreamResult } from '../../src/common/decode-stream.ts';
import { eventFrame } from '../../src/common/sse.ts';
import {
  collectOpenAIChatCompletionsProtocolEventsToResult,
  decodeOpenAIChatCompletionsStream,
  isOpenAIChatCompletionsErrorEvent,
  openaiChatCompletionsProtocolFrameToSSEFrame,
  parseOpenAIChatCompletionsStream,
  type OpenAIChatCompletionsStreamEventEx,
} from '../../src/openai-chat-completions/index.ts';
import { collectAsync, formatSseFrames, hangingSseFrames, sseFrame, sseFrameBody, sseFrames } from '../common/test-utils.ts';
import { assertEquals, assertRejects } from '@floway-dev/test-utils';

const collect = async <T>(events: AsyncIterable<T>): Promise<T[]> => {
  const collected: T[] = [];
  for await (const event of events) collected.push(event);
  return collected;
};

const chatChunk = (choices: { index: number; delta: Record<string, unknown>; finish_reason?: string | null }[], extra: Record<string, unknown> = {}) => ({
  id: 'chatcmpl-1',
  object: 'chat.completion.chunk' as const,
  created: 1,
  model: 'gpt-test',
  choices,
  ...extra,
});

test('parseOpenAIChatCompletionsStream rejects upstream OpenAI Chat Completions SSE error payloads', async () => {
  await assertRejects(
    async () => {
      await collect(parseOpenAIChatCompletionsStream(sseFrameBody(
        sseFrame(
          JSON.stringify({
            error: {
              type: 'server_error',
              message: 'upstream chat failed',
            },
          }),
        ),
      )));
    },
    Error,
    'upstream chat failed',
  );
});

test('parseOpenAIChatCompletionsStream rejects string-valued SSE error payloads and ignores empty or null error fields', async () => {
  await assertRejects(
    async () => {
      await collect(parseOpenAIChatCompletionsStream(sseFrameBody(
        sseFrame(JSON.stringify({ error: 'rate limit' })),
      )));
    },
    Error,
    'rate limit',
  );

  const frames = await collect(parseOpenAIChatCompletionsStream(sseFrameBody(
    sseFrame(JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'a' }, finish_reason: null }], error: null })),
    sseFrame(JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }], error: '' })),
    sseFrame('[DONE]'),
  )));
  assertEquals(frames.length, 3);
  assertEquals(frames[2].type, 'done');
});

test('decodeOpenAIChatCompletionsStream completes immediately on [DONE] without waiting for transport EOF', async () => {
  const first = chatChunk([{ index: 0, delta: { content: 'hello' }, finish_reason: null }]);
  const second = chatChunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);

  const items = await collectAsync(decodeOpenAIChatCompletionsStream(hangingSseFrames(
    formatSseFrames(
      sseFrame(JSON.stringify(first)),
      sseFrame(JSON.stringify(second)),
      sseFrame('[DONE]'),
    ),
  )));

  assertEquals(items, [streamOk(first), streamOk(second)]);
});

test('decodeOpenAIChatCompletionsStream emits object and string wire error payloads as typed Ok events and ignores null or empty error fields', async () => {
  const objectError = { error: { type: 'server_error', message: 'upstream chat failed' } };
  const objectItems = await collectAsync(decodeOpenAIChatCompletionsStream(hangingSseFrames(
    formatSseFrames(sseFrame(JSON.stringify(objectError))),
  )));
  assertEquals(objectItems, [streamOk(objectError)]);
  assertEquals(objectItems[0]?.ok === true && isOpenAIChatCompletionsErrorEvent(objectItems[0].value), true);

  const stringError = { error: 'rate limit' };
  const stringItems = await collectAsync(decodeOpenAIChatCompletionsStream(hangingSseFrames(
    formatSseFrames(sseFrame(JSON.stringify(stringError))),
  )));
  assertEquals(stringItems, [streamOk(stringError)]);
  assertEquals(stringItems[0]?.ok === true && isOpenAIChatCompletionsErrorEvent(stringItems[0].value), true);

  // Verify protocol helpers accept OpenAIChatCompletionsStreamEventEx cleanly.
  const narrowedError: OpenAIChatCompletionsStreamEventEx = stringError;
  assertEquals(
    openaiChatCompletionsProtocolFrameToSSEFrame(eventFrame(narrowedError), { includeUsageChunk: false }),
    sseFrame(JSON.stringify(stringError)),
  );
  await assertRejects(
    async () => await collectOpenAIChatCompletionsProtocolEventsToResult((async function* () {
      yield eventFrame(narrowedError);
    })()),
    Error,
    'rate limit',
  );

  const nullErrorChunk = chatChunk([{ index: 0, delta: { content: 'a' }, finish_reason: null }], { error: null });
  const emptyErrorChunk = chatChunk([{ index: 0, delta: { content: 'b' }, finish_reason: 'stop' }], { error: '' });
  const normalItems = await collectAsync(decodeOpenAIChatCompletionsStream(sseFrames(
    formatSseFrames(
      sseFrame(JSON.stringify(nullErrorChunk)),
      sseFrame(JSON.stringify(emptyErrorChunk)),
    ),
  )));
  assertEquals(normalItems, [streamOk(nullErrorChunk), streamOk(emptyErrorChunk)]);
});

test('decodeOpenAIChatCompletionsStream enforces expectedChoices on EOF without [DONE] and ignores empty finish_reason', async () => {
  const emptyFinish = chatChunk([{ index: 0, delta: { content: 'hi' }, finish_reason: '' }]);
  const incompleteSingle = await collectAsync(decodeOpenAIChatCompletionsStream(sseFrames(
    formatSseFrames(sseFrame(JSON.stringify(emptyFinish))),
  )));
  assertEquals(incompleteSingle, [
    streamOk(emptyFinish),
    streamErr({ kind: 'incomplete', message: 'OpenAI Chat Completions stream ended before all choices finished.' }),
  ]);

  const choice0Done = chatChunk([{ index: 0, delta: { content: 'a' }, finish_reason: 'stop' }]);
  const outOfRangeDone = chatChunk([{ index: 2, delta: { content: 'x' }, finish_reason: 'stop' }]);
  const incompleteMulti = await collectAsync(decodeOpenAIChatCompletionsStream(
    sseFrames(formatSseFrames(sseFrame(JSON.stringify(choice0Done)), sseFrame(JSON.stringify(outOfRangeDone)))),
    { expectedChoices: 2 },
  ));
  assertEquals(incompleteMulti, [
    streamOk(choice0Done),
    streamOk(outOfRangeDone),
    streamErr({ kind: 'incomplete', message: 'OpenAI Chat Completions stream ended before all choices finished.' }),
  ]);

  const choice1Done = chatChunk([{ index: 1, delta: { content: 'b' }, finish_reason: 'length' }]);
  const completeMulti = await collectAsync(decodeOpenAIChatCompletionsStream(
    sseFrames(formatSseFrames(sseFrame(JSON.stringify(choice0Done)), sseFrame(JSON.stringify(choice1Done)))),
    { expectedChoices: 2 },
  ));
  assertEquals(completeMulti, [streamOk(choice0Done), streamOk(choice1Done)]);
});

test('decodeOpenAIChatCompletionsStream handles malformed JSON, transport Err, and abort-first semantics with nothing after Err', async () => {
  const first = chatChunk([{ index: 0, delta: { content: 'a' }, finish_reason: null }]);

  const malformed = await collectAsync(decodeOpenAIChatCompletionsStream(sseFrames(
    formatSseFrames(sseFrame(JSON.stringify(first)), sseFrame('{not-json'), sseFrame('[DONE]')),
  )));
  assertEquals(malformed.length, 2);
  assertEquals(malformed[0], streamOk(first));
  assertEquals(malformed[1]?.ok === false && malformed[1].error.kind === 'parse', true);

  const transportErr = new Error('connection dropped');
  const transportItems = await collectAsync(decodeOpenAIChatCompletionsStream(sseFrames(
    formatSseFrames(sseFrame(JSON.stringify(first))),
    streamErr<Error>(transportErr),
    formatSseFrames(sseFrame('[DONE]')),
  )));
  assertEquals(transportItems, [
    streamOk(first),
    streamErr({ kind: 'transport', error: transportErr }),
  ]);

  const abortOnTransport = new AbortController();
  const abortedTransportSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(first)))));
    abortOnTransport.abort('caller-cancelled');
    yield streamErr(new Error('socket closed'));
  })();
  assertEquals(
    await collectAsync(decodeOpenAIChatCompletionsStream(decodeSSEFrames(abortedTransportSource), { signal: abortOnTransport.signal })),
    [
      streamOk(first),
      streamErr({ kind: 'aborted', reason: 'caller-cancelled' }),
    ],
  );

  const abortOnIncompleteEof = new AbortController();
  const abortedIncompleteSource = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(first)))));
    abortOnIncompleteEof.abort('stopped-early');
  })();
  assertEquals(
    await collectAsync(decodeOpenAIChatCompletionsStream(decodeSSEFrames(abortedIncompleteSource), { signal: abortOnIncompleteEof.signal })),
    [
      streamOk(first),
      streamErr({ kind: 'aborted', reason: 'stopped-early' }),
    ],
  );

  const abortAfterComplete = new AbortController();
  const finished = chatChunk([{ index: 0, delta: { content: 'done' }, finish_reason: 'stop' }]);
  const completeBeforeAbort = (async function* (): AsyncGenerator<StreamResult<Uint8Array, Error>> {
    yield streamOk(new TextEncoder().encode(formatSseFrames(sseFrame(JSON.stringify(finished)))));
    abortAfterComplete.abort('late-cancel');
  })();
  assertEquals(
    await collectAsync(decodeOpenAIChatCompletionsStream(decodeSSEFrames(completeBeforeAbort), { signal: abortAfterComplete.signal })),
    [streamOk(finished)],
  );
});
