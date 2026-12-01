import { expect, test } from 'vitest';

import type { CopilotCacheableMessage } from '../../../../src/pipelines/chat/openai-chat-completions/lib/shape.ts';
import { abortOnChatToolArgumentWhitespaceStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/abort-on-tool-argument-whitespace.ts';
import { compressOpenAIChatCompletionsImagesStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/compress-images.ts';
import { shapeOpenAIChatCompletionsStage } from '../../../../src/pipelines/chat/openai-chat-completions/stages/shape-request.ts';
import { copilotOperationFacts } from '../../../../src/pipelines/common/facts.ts';
import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../src/pipelines/common/lib/whitespace-overflow.ts';
import { copilotBaseHeadersStage } from '../../../../src/pipelines/common/stages/base-headers.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Result } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  assert,
  assertEquals,
  collectManagedStream,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '@floway-dev/test-utils';
import { upstreamEntrySlots, type UpstreamModel, type UpstreamOutcome, type UpstreamSnapshot } from '@floway-dev/upstream';

const chatModel = (id = 'gpt-test'): UpstreamModel => stubUpstreamModel({
  id,
  upstreamModelId: id,
  endpoints: { openaiChatCompletions: {} },
  upstreamData: { rawModels: [{ id, supported_endpoints: ['/chat/completions'] }] },
});

const baseChunk = (overrides: Partial<OpenAIChatCompletionsStreamEvent>): OpenAIChatCompletionsStreamEvent => ({
  id: 'chatcmpl_1',
  object: 'chat.completion.chunk',
  created: 0,
  model: 'gpt-test',
  choices: [],
  ...overrides,
});

const runChatStages = async (options: {
  readonly payload: OpenAIChatCompletionsPayloadEx;
  readonly model?: UpstreamModel;
  readonly imageProcessor?: ImageProcessor;
  readonly produceStream?: () => AsyncGenerator<Result<OpenAIChatCompletionsStreamEvent, ProtocolStreamError<never>>>;
}) => {
  const space = withCanarySpace(copilotOperationFacts<'openaiChatCompletions'>());
  let captured: { headers: HttpHeaders; payload: OpenAIChatCompletionsPayloadEx; rawModelId: string } | undefined;

  const terminal = space.defineStage({
    name: 'test-chat-terminal',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        'copilot.rawModelId': required<string>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        [PIPELINE_CANARY_KEY]: optional<unknown>(),
      },
    },
    execute: async (facts, scope) => {
      captured = {
        headers: facts['http.headers'],
        payload: facts.payload,
        rawModelId: facts['copilot.rawModelId'],
      };
      const stream = scope.createStream(
        options.produceStream ?? (async function* () {}),
      );
      return withCanaryResponse(
        { http: null, outcome: { kind: 'stream', stream } satisfies UpstreamOutcome<'openaiChatCompletions'> },
        'chat-canary',
      );
    },
  });

  const pipeline = space.compose('test:openai-chat-completions', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: withCanaryExit({
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
    }),
    stages: [
      copilotBaseHeadersStage,
      shapeOpenAIChatCompletionsStage,
      compressOpenAIChatCompletionsImagesStage,
      abortOnChatToolArgumentWhitespaceStage,
    ],
    ending: terminal,
  });

  const testHost = createTestHostScope();
  const call = testHost.host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
      model: options.model ?? chatModel(),
      payload: options.payload,
    },
    {
      services: stubUpstreamServices(
        options.imageProcessor === undefined ? {} : { imageProcessor: options.imageProcessor },
      ),
    },
  );

  const result = await call;
  return { testHost, call, result, getCaptured: () => captured };
};

test('attaches cache markers to first two systems and last two non-systems, sets initiator/vision headers, and compresses images via explicit service', async () => {
  let compressCalls = 0;
  const processor: ImageProcessor = {
    compressToWebp: async () => {
      compressCalls++;
      return new Uint8Array([1, 2, 3]);
    },
  };

  const payload: OpenAIChatCompletionsPayloadEx = {
    model: 'gpt-test',
    messages: [
      { role: 'system', content: 'system A' },
      { role: 'system', content: 'system B' },
      { role: 'system', content: '' },
      { role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA', detail: 'high' } }] },
      { role: 'assistant', content: 'reply 1' },
      { role: 'tool', tool_call_id: 'call_1', content: 'result' },
    ],
  };

  const run = await runChatStages({ payload, imageProcessor: processor });
  if (run.result.outcome.kind === 'stream') {
    await collectManagedStream(run.testHost.host, run.result.outcome.stream);
  }
  run.testHost.host.discard(run.call);
  run.testHost.host.close();
  await run.testHost.settle();

  const captured = run.getCaptured()!;
  assertEquals(run.result[PIPELINE_CANARY_KEY], 'chat-canary');
  assertEquals(getHeader(captured.headers, 'x-initiator'), 'agent');
  assertEquals(getHeader(captured.headers, 'copilot-vision-request'), 'true');
  assertEquals(compressCalls, 1);

  const marked = captured.payload.messages.flatMap((m, i) => ((m as CopilotCacheableMessage).copilot_cache_control ? [i] : []));
  assertEquals(marked, [0, 1, 4, 5]);

  const userContent = captured.payload.messages[3].content;
  assert(Array.isArray(userContent) && userContent[1]?.type === 'image_url');
  assertEquals(userContent[1].image_url.url, 'data:image/webp;base64,AQID');
  assertEquals(userContent[1].image_url.detail, 'high');
});

test('skips image compression cleanly when imageProcessor is undefined', async () => {
  const payload: OpenAIChatCompletionsPayloadEx = {
    model: 'gpt-test',
    messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    ],
  };

  const run = await runChatStages({ payload });
  if (run.result.outcome.kind === 'stream') {
    await collectManagedStream(run.testHost.host, run.result.outcome.stream);
  }
  run.testHost.host.discard(run.call);
  run.testHost.host.close();
  await run.testHost.settle();

  const userContent = run.getCaptured()!.payload.messages[0].content;
  assert(Array.isArray(userContent) && userContent[0]?.type === 'image_url');
  assertEquals(userContent[0].image_url.url, 'data:image/png;base64,AAAA');
});

test('whitespace guard yields terminal Err BEFORE discarding the remaining source stream', async () => {
  const events: string[] = [];
  let releaseTail!: () => void;
  const tailGate = new Promise<void>(resolve => { releaseTail = resolve; });

  const offendingArgs = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1);
  const run = await runChatStages({
    payload: { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] },
    async *produceStream() {
      events.push('source:yield-offending');
      yield {
        ok: true,
        value: baseChunk({
          choices: [{
            index: 0,
            delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'noop', arguments: offendingArgs } }] },
            finish_reason: null,
          }],
        }),
      };
      events.push('source:pulled-for-drain');
      await tailGate;
      yield { ok: true, value: baseChunk({ choices: [] }) };
      events.push('source:drained-done');
    },
  });

  if (run.result.outcome.kind !== 'stream') throw new Error('expected stream');
  const cursor = run.testHost.host.read(run.result.outcome.stream);

  const first = await cursor.next();
  assert(!first.done && !first.value.ok);
  events.push('consumer:received-err');
  expect(first.value.error.kind).toBe('protocol');

  // Yield a microtask tick to confirm the source has NOT been pulled for drain
  // before the guard's `yield` resumes.
  await Promise.resolve();
  expect(events).toEqual(['source:yield-offending', 'consumer:received-err']);

  // Now finish reading to done: `yield` resumes -> `cursor.discard()` starts background drain!
  const end = await cursor.next();
  expect(end.done).toBe(true);
  releaseTail();
  run.testHost.host.discard(run.call);
  run.testHost.host.close();
  await run.testHost.settle();

  expect(events).toEqual([
    'source:yield-offending',
    'consumer:received-err',
    'source:pulled-for-drain',
    'source:drained-done',
  ]);
  expect(run.testHost.errors).toEqual([]);
});

test('whitespace guard tracks per-index counters independently and forwards upstream Err cleanly', async () => {
  const safeArgs = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE);
  const safeChunk = baseChunk({
    choices: [{
      index: 0,
      delta: {
        tool_calls: [
          { index: 0, id: 'call_a', type: 'function', function: { name: 'a', arguments: safeArgs } },
          { index: 1, id: 'call_b', type: 'function', function: { name: 'b', arguments: safeArgs } },
        ],
      },
      finish_reason: null,
    }],
  });

  const okRun = await runChatStages({
    payload: { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] },
    async *produceStream() {
      yield { ok: true, value: safeChunk };
    },
  });
  if (okRun.result.outcome.kind !== 'stream') throw new Error('expected stream');
  const okCollected = await collectManagedStream(okRun.testHost.host, okRun.result.outcome.stream);
  okRun.testHost.host.discard(okRun.call);
  okRun.testHost.host.close();
  await okRun.testHost.settle();
  expect(okCollected).toEqual({ ok: true, items: [safeChunk] });

  const upstreamErr: ProtocolStreamError<never> = { kind: 'protocol', cause: new Error('upstream broke') };
  const errRun = await runChatStages({
    payload: { model: 'gpt-test', messages: [{ role: 'user', content: 'hi' }] },
    async *produceStream() {
      yield { ok: false, error: upstreamErr };
    },
  });
  if (errRun.result.outcome.kind !== 'stream') throw new Error('expected stream');
  const errCollected = await collectManagedStream(errRun.testHost.host, errRun.result.outcome.stream);
  errRun.testHost.host.discard(errRun.call);
  errRun.testHost.host.close();
  await errRun.testHost.settle();
  expect(errCollected).toEqual({ ok: false, items: [], error: upstreamErr });
});
