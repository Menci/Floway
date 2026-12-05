import { Hono } from 'hono';
import { beforeEach, expect, test } from 'vitest';

import { respondAnthropicMessages } from '../../../../src/data-plane/chat/anthropic-messages/respond.ts';
import type { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import { initRepo } from '../../../../src/repo/index.ts';
import { tokenCountsFromUsage } from '../../../../src/repo/usage-metrics.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import { mockChatGatewayCtx } from '../../../test-utils/gateway-ctx.ts';
import { ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE, type AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { eventFrame } from '@floway-dev/protocols/common';
import { assertEquals, mockPerfTelemetryContext, testTelemetryModelIdentity } from '@floway-dev/test-utils';
import { toInternalDebugError, internalErrorResult, eventResult, type EventResultMetadata } from '@floway-dev/upstream';

beforeEach(() => { initRepo(new InMemoryRepo()); });

test.each([false, true])('anthropic-messages internal failures preserve transport shape and namespaced diagnostics (stream=%s)', async stream => {
  const cause = new TypeError('nested');
  cause.stack = 'TypeError: nested\n  at nested';
  const failure = new Error('broken', { cause });
  failure.stack = 'Error: broken\n  at render';
  const diagnostic = { name: 'Error', stack: failure.stack, cause: { name: 'TypeError', message: 'nested', stack: cause.stack }, target_api: 'anthropicMessages' };
  const app = new Hono().get('/', c => respondAnthropicMessages(c, stream
    ? eventResult((async function* () { throw failure; })(), testTelemetryModelIdentity)
    : internalErrorResult(503, toInternalDebugError(failure, 'anthropicMessages')), stream, mockChatGatewayCtx()));
  const response = await app.request('/');
  assertEquals(response.status, stream ? 200 : 503);
  const text = await response.text();
  const body = stream ? JSON.parse(text.split('\n').find(line => line.startsWith('data: '))!.slice(6)) : JSON.parse(text);
  assertEquals(body, { type: 'error', error: { type: stream ? 'api_error' : 'internal_error', message: 'broken', provider_specific_fields: stream ? { name: diagnostic.name, stack: diagnostic.stack, cause: diagnostic.cause } : diagnostic } });
  if (stream) assertEquals(text.includes('event: error'), true);
});

test('anthropic-messages collecting a broken stream retains the nested error cause in an HTTP 502', async () => {
  const cause = new TypeError('nested'); cause.stack = 'TypeError: nested';
  const failure = new Error('broken', { cause }); failure.stack = 'Error: broken';
  const app = new Hono().get('/', c => respondAnthropicMessages(c, eventResult((async function* () { throw failure; })(), testTelemetryModelIdentity), false, mockChatGatewayCtx()));
  const response = await app.request('/');
  assertEquals(response.status, 502);
  assertEquals(await response.json(), { type: 'error', error: { type: 'internal_error', message: 'broken', provider_specific_fields: { name: 'Error', stack: failure.stack, cause: { name: 'TypeError', message: 'nested', stack: cause.stack } } } });
});

test.each([
  { type: 'invalid_request_error', status: 400 },
  { type: 'authentication_error', status: 401 },
  { type: 'billing_error', status: 402 },
  { type: 'permission_error', status: 403 },
  { type: 'not_found_error', status: 404 },
  { type: 'conflict_error', status: 409 },
  { type: 'request_too_large', status: 413 },
  { type: 'rate_limit_error', status: 429 },
  { type: 'api_error', status: 500 },
  { type: 'timeout_error', status: 504 },
  { type: 'overloaded_error', status: 529 },
  { type: 'vendor_failure', status: 502 },
] as const)('anthropic-messages non-streaming in-stream $type maps to HTTP $status and preserves the envelope', async ({ type, status }) => {
  const errorEvent = {
    type: 'error' as const,
    error: {
      type,
      message: `${type} detail`,
      details: { error_code: 'example_code' },
      provider_specific_fields: { upstream_code: 'u_1' },
    },
    request_id: 'req_upstream_1',
  };
  const frames = async function* () {
    yield eventFrame<AnthropicMessagesStreamEventEx>(errorEvent);
  };
  const http = {
    status: 200,
    headers: new Headers({ 'content-type': 'text/event-stream', 'request-id': 'req_header_1' }),
  };
  const app = new Hono().get('/', c => respondAnthropicMessages(c, eventResult(frames(), testTelemetryModelIdentity, { http }), false, mockChatGatewayCtx()));
  const response = await app.request('/');

  expect(response.status).toBe(status);
  expect(response.headers.get('content-type')).toContain('application/json');
  expect(response.headers.get('request-id')).toBe('req_header_1');
  expect(await response.json()).toEqual(errorEvent);
});

test('anthropic-messages non-streaming mid-stream error after message_start settles accumulated usage once and preserves error envelope', async () => {
  const errorEvent = {
    type: 'error' as const,
    error: { type: 'overloaded_error', message: 'Overloaded' },
  };
  const repo = new InMemoryRepo();
  initRepo(repo);
  const background: Promise<unknown>[] = [];
  const modelIdentity = { ...testTelemetryModelIdentity, upstream: 'anthropic-upstream' };
  const telemetry = mockPerfTelemetryContext({ keyId: 'key_test', upstream: modelIdentity.upstream, runtimeLocation: 'TEST' });
  let resolveMetadata!: (metadata: EventResultMetadata) => void;
  const finalMetadata = new Promise<EventResultMetadata>(resolve => { resolveMetadata = resolve; });
  const dumpCalls: string[] = [];
  const dump = {
    frame: () => { dumpCalls.push('frame'); },
    failed: () => { dumpCalls.push('failed'); },
    success: () => { dumpCalls.push('success'); },
  } as unknown as DumpAccumulator;

  const frames = async function* () {
    try {
      yield eventFrame<AnthropicMessagesStreamEventEx>({
        type: 'message_start',
        message: {
          id: 'msg_partial',
          type: 'message',
          role: 'assistant',
          model: 'claude-test',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          stop_details: null,
          container: null,
          diagnostics: null,
          usage: {
            input_tokens: 10,
            output_tokens: 0,
            cache_creation: null,
            cache_creation_input_tokens: 2,
            cache_read_input_tokens: 3,
            inference_geo: null,
            output_tokens_details: null,
            server_tool_use: null,
            service_tier: null,
          },
        },
      });
      yield eventFrame<AnthropicMessagesStreamEventEx>({
        type: 'content_block_start',
        index: 0,
        content_block: { type: 'text', text: '', citations: null },
      });
      yield eventFrame<AnthropicMessagesStreamEventEx>({
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: 'partial' },
      });
      yield eventFrame<AnthropicMessagesStreamEventEx>(errorEvent);
    } finally {
      resolveMetadata({
        modelIdentity,
        performance: telemetry,
        billableTurns: [{ modelIdentity, usage: { input: 10, cacheRead: 3, cacheWrite: 2, cacheWrite1h: 0, output: 4 } }],
      });
    }
  };

  const ctx = mockChatGatewayCtx({
    dump,
    backgroundScheduler: promise => { background.push(promise); },
    attempt: { timing: { upstreamCallStartedAt: 0, firstOutputTokenAt: 1 }, telemetry },
  });
  const result = eventResult(frames(), testTelemetryModelIdentity, {
    performance: telemetry,
    finalMetadata,
  });
  const app = new Hono().get('/', c => respondAnthropicMessages(c, result, false, ctx));
  const response = await app.request('/');

  expect(response.status).toBe(529);
  expect(await response.json()).toEqual(errorEvent);
  expect(dumpCalls.filter(call => call !== 'frame')).toEqual(['failed', 'success']);

  await Promise.all(background);
  const usage = await repo.usage.listAll();
  expect(usage).toHaveLength(1);
  expect(usage[0]).toMatchObject({ requests: 1, upstream: modelIdentity.upstream });
  expect(tokenCountsFromUsage(usage[0])).toEqual({ input: 10, input_cache_read: 3, input_cache_write: 2, output: 4 });
  const performance = await repo.performance.listAll();
  expect(performance).toHaveLength(1);
  expect(performance[0]).toMatchObject({ requests: 1, errorsWithOutput: 1, errorsNoOutput: 0, ttftSamplesOk: 0, tpotSamples: 1 });
});

test('anthropic-messages non-streaming premature EOF and malformed error frames still return HTTP 502 internal_error with stack', async () => {
  const eofApp = new Hono().get('/', c => respondAnthropicMessages(
    c,
    eventResult((async function* () {
      yield eventFrame<AnthropicMessagesStreamEventEx>({ type: 'ping' });
    })(), testTelemetryModelIdentity),
    false,
    mockChatGatewayCtx(),
  ));
  const eofResponse = await eofApp.request('/');
  expect(eofResponse.status).toBe(502);
  const eofBody = await eofResponse.json() as { type: string; error: { type: string; message: string; provider_specific_fields: { name: string; stack?: string } } };
  expect(eofBody.type).toBe('error');
  expect(eofBody.error.type).toBe('internal_error');
  expect(eofBody.error.message).toBe(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE);
  expect(eofBody.error.provider_specific_fields.name).toBe('Error');
  expect(typeof eofBody.error.provider_specific_fields.stack).toBe('string');

  const malformedApp = new Hono().get('/', c => respondAnthropicMessages(
    c,
    eventResult((async function* () {
      yield eventFrame({ type: 'error' } as unknown as AnthropicMessagesStreamEventEx);
    })(), testTelemetryModelIdentity),
    false,
    mockChatGatewayCtx(),
  ));
  const malformedResponse = await malformedApp.request('/');
  expect(malformedResponse.status).toBe(502);
  const malformedBody = await malformedResponse.json() as { type: string; error: { type: string; provider_specific_fields: { name: string; stack?: string } } };
  expect(malformedBody.type).toBe('error');
  expect(malformedBody.error.type).toBe('internal_error');
  expect(malformedBody.error.provider_specific_fields.name).toBe('Error');
  expect(typeof malformedBody.error.provider_specific_fields.stack).toBe('string');
});
