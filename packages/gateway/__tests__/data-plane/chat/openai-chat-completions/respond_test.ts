import { Hono } from 'hono';
import { expect, test } from 'vitest';

import { respondOpenAIChatCompletions } from '../../../../src/data-plane/chat/openai-chat-completions/respond.ts';
import type { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { mockChatGatewayCtx } from '../../../test-utils/gateway-ctx.ts';
import { eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import { assert, assertEquals, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { toInternalDebugError, internalErrorResult, eventResult } from '@floway-dev/upstream';

const recordingDump = () => {
  const frames: ProtocolFrame<OpenAIChatCompletionsStreamEvent>[] = [];
  return {
    frames,
    dump: {
      failed: () => {},
      success: () => {},
      frame: (frame: ProtocolFrame<OpenAIChatCompletionsStreamEvent>) => { frames.push(frame); },
    } as unknown as DumpAccumulator,
  };
};

const chunk = (text: string): OpenAIChatCompletionsStreamEvent => ({
  id: 'x', object: 'chat.completion.chunk', created: 0, model: 'm',
  choices: [{  index: 0, delta: { content: text }, finish_reason: null }],
});

const serve = async (dump: DumpAccumulator, frames: AsyncGenerator<ProtocolFrame<OpenAIChatCompletionsStreamEvent>>, expectedChoices?: number): Promise<string> => {
  const ctx = mockChatGatewayCtx({ wantsStream: true, dump });
  const app = new Hono().get('/', c =>
    respondOpenAIChatCompletions(c, eventResult(frames, testTelemetryModelIdentity), true, true, ctx, expectedChoices));
  return await (await app.request('/')).text();
};

test('the error frame the client is sent is recorded like every other frame', async () => {
  const { dump, frames } = recordingDump();
  const body = await serve(dump, (async function* () {
    yield eventFrame(chunk('hi'));
    throw new RangeError('cache token counts exceed inclusive input tokens: 479 - 13312 - 0');
  })());

  expect(body).toContain('data: {"error":');
  expect(body).not.toContain('event: error');
  expect(body).toContain('cache token counts exceed inclusive input tokens');
  expect(body).not.toContain('data: [DONE]');

  // And the recorded turn now ends on the same event rather than on the last
  // good chunk.
  assertEquals(frames.length, 2);
  const last = frames[1];
  assert(last.type === 'event', 'expected an event frame');
  const payload = last.event as unknown as { error?: { message?: string } };
  assertEquals(payload.error?.message, 'cache token counts exceed inclusive input tokens: 479 - 13312 - 0');
});

test.each([1, 2])('EOF with one finished choice and %i requested choices', async expectedChoices => {
  const { dump, frames } = recordingDump();
  const body = await serve(dump, (async function* () {
    yield eventFrame(chunk('usable'));
    yield eventFrame({ ...chunk(''), choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  })(), expectedChoices);
  expect(body).toContain('usable');
  expect(body.includes('data: {"error":')).toBe(expectedChoices === 2);
  expect(frames).toHaveLength(expectedChoices === 2 ? 3 : 2);
});

test.each([false, true])('openai-chat-completions internal failures preserve transport shape and namespaced diagnostics (stream=%s)', async stream => {
  const cause = new TypeError('nested');
  cause.stack = 'TypeError: nested\n  at nested';
  const failure = new Error('broken', { cause });
  failure.stack = 'Error: broken\n  at render';
  const diagnostic = { name: 'Error', stack: failure.stack, cause: { name: 'TypeError', message: 'nested', stack: cause.stack }, target_api: 'anthropicMessages' };
  const app = new Hono().get('/', c => respondOpenAIChatCompletions(c, stream
    ? eventResult((async function* () { throw failure; })(), testTelemetryModelIdentity)
    : internalErrorResult(503, toInternalDebugError(failure, 'anthropicMessages')), stream, true, mockChatGatewayCtx()));
  const response = await app.request('/');
  assertEquals(response.status, stream ? 200 : 503);
  const text = await response.text();
  const body = stream ? JSON.parse(text.split('\n').find(line => line.startsWith('data: '))!.slice(6)) : JSON.parse(text);
  assertEquals(body, { error: { type: 'internal_error', message: 'broken', provider_specific_fields: stream ? { name: diagnostic.name, stack: diagnostic.stack, cause: diagnostic.cause } : diagnostic } });
  if (stream) assertEquals(text.startsWith('data: {"error":'), true);
});

test('openai-chat-completions collecting a broken stream retains the nested error cause in an HTTP 502', async () => {
  const cause = new TypeError('nested'); cause.stack = 'TypeError: nested';
  const failure = new Error('broken', { cause }); failure.stack = 'Error: broken';
  const app = new Hono().get('/', c => respondOpenAIChatCompletions(c, eventResult((async function* () { throw failure; })(), testTelemetryModelIdentity), false, true, mockChatGatewayCtx()));
  const response = await app.request('/');
  assertEquals(response.status, 502);
  assertEquals(await response.json(), { error: { type: 'internal_error', message: 'broken', provider_specific_fields: { name: 'Error', stack: failure.stack, cause: { name: 'TypeError', message: 'nested', stack: cause.stack } } } });
});

test('empty-string finish_reason does not count as choice completion on EOF without DONE', async () => {
  const { dump } = recordingDump();
  const body = await serve(dump, (async function* () {
    yield eventFrame({ ...chunk('partial'), choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: '' }] });
  })(), 1);
  expect(body).toContain('partial');
  expect(body).toContain('OpenAI Chat Completions stream ended before all choices finished.');
  expect(body).not.toContain('data: [DONE]');
});

test('string-valued SSE error frame terminates the stream as a protocol error', async () => {
  const { dump, frames } = recordingDump();
  const body = await serve(dump, (async function* () {
    yield eventFrame(chunk('before'));
    yield eventFrame({ error: 'rate limit' } as unknown as OpenAIChatCompletionsStreamEvent);
  })(), 1);
  expect(body).toContain('data: {"error":"rate limit"}');
  expect(body).not.toContain('OpenAI Chat Completions stream ended before all choices finished.');
  expect(body).not.toContain('data: [DONE]');
  expect(frames).toHaveLength(2);
});
