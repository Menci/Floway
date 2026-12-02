import { describe, expect, test } from 'vitest';

import { clearInProcessCopilotTokenCache } from '../../../../src/auth.ts';
import { unwrapCopilotItemId, wrapCopilotItemId } from '../../../../src/pipelines/chat/openai-responses/lib/item-id-carrier.ts';
import { stripImageGeneration } from '../../../../src/pipelines/chat/openai-responses/lib/shape.ts';
import { abortOnResponsesToolArgumentWhitespaceStage } from '../../../../src/pipelines/chat/openai-responses/stages/abort-on-tool-argument-whitespace.ts';
import { createOpenAIResponsesCompressImagesStage } from '../../../../src/pipelines/chat/openai-responses/stages/compress-images.ts';
import { createOpenAIResponsesItemIdMembraneStage } from '../../../../src/pipelines/chat/openai-responses/stages/item-id-membrane.ts';
import { createOpenAIResponsesShapeStage } from '../../../../src/pipelines/chat/openai-responses/stages/shape-request.ts';
import { copilotOperationFacts } from '../../../../src/pipelines/common/facts.ts';
import { MAX_CONSECUTIVE_WHITESPACE } from '../../../../src/pipelines/common/lib/whitespace-overflow.ts';
import { copilotBaseHeadersStage } from '../../../../src/pipelines/common/stages/base-headers.ts';
import { copilotUpstreamPlugin } from '../../../../src/upstream.ts';
import { getHeader, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { asEntry, required, type Result } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import { isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  assert,
  assertEquals,
  collectManagedStream,
  createTestHostScope,
  jsonResponse,
  PIPELINE_CANARY_KEY,
  sseResponse,
  stubUpstreamModel,
  stubUpstreamRuntimeRepo,
  stubUpstreamServices,
  stubUpstreamSnapshot,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '@floway-dev/test-utils';
import { upstreamEntrySlots, type UpstreamModel, type UpstreamOutcome, type UpstreamRecord, type UpstreamSnapshot } from '@floway-dev/upstream';

const responsesModel = (id = 'gpt-5.6-sol'): UpstreamModel => stubUpstreamModel({
  id,
  upstreamModelId: id,
  endpoints: { openaiResponses: {} },
  upstreamData: { rawModels: [{ id, supported_endpoints: ['/responses'] }] },
});

const responseFixture = (output: OpenAIResponsesOutputItemEx[]): OpenAIResponsesResultEx => ({
  id: 'resp_test',
  object: 'response',
  model: 'gpt-5.6-sol',
  output,
  status: 'completed',
  incomplete_details: null,
  error: null,
  usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
});

const outputItemEvent = (
  kind: 'added' | 'done',
  outputIndex: number,
  item: OpenAIResponsesOutputItemEx,
): OpenAIResponsesStreamEventEx => ({
  type: kind === 'added' ? 'response.output_item.added' : 'response.output_item.done',
  output_index: outputIndex,
  item,
});

const runResponsesStages = async (options: {
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly model?: UpstreamModel;
  readonly imageProcessor?: ImageProcessor;
  readonly produceStream?: () => AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<never>>>;
}) => {
  const space = withCanarySpace(copilotOperationFacts<'openaiResponses'>());
  let captured: { headers: HttpHeaders; payload: CanonicalOpenAIResponsesPayload; rawModelId: string } | undefined;

  const terminal = space.defineStage({
    name: 'test-responses-terminal',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        payload: required<CanonicalOpenAIResponsesPayload>(),
        'copilot.rawModelId': required<string>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
        [PIPELINE_CANARY_KEY]: required<unknown>(),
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
        { http: null, outcome: { kind: 'stream', stream } satisfies UpstreamOutcome<'openaiResponses'> },
        'responses-canary',
      );
    },
  });

  const pipeline = space.compose('test:openai-responses', {
    entry: upstreamEntrySlots<'openaiResponses'>(),
    exit: withCanaryExit({
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponses'>>(),
    }),
    stages: [
      copilotBaseHeadersStage,
      createOpenAIResponsesShapeStage('openaiResponses'),
      createOpenAIResponsesCompressImagesStage<'openaiResponses'>(),
      createOpenAIResponsesItemIdMembraneStage('openaiResponses'),
      abortOnResponsesToolArgumentWhitespaceStage,
    ],
    ending: terminal,
  });

  const testHost = createTestHostScope();
  const call = testHost.host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
      model: options.model ?? responsesModel(),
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

describe('Copilot item id carrier', () => {
  test.each([
    ['raw', 'not base64!'],
    ['base64', btoa('upstream opaque bytes')],
    ['base64url', '--__'],
  ])('round-trips %s blobs and their upstream ids', (_label, original) => {
    const wrapped = wrapCopilotItemId(original, 'rs_upstream');
    expect(unwrapCopilotItemId(wrapped)).toEqual({
      kind: 'owned',
      value: original,
      version: 1,
      origin: _label === 'base64' ? 'base64' : _label === 'base64url' ? 'base64url' : 'raw',
      id: 'rs_upstream',
    });
  });

  test('round-trips raw UTF-16 code units and leaves malformed/non-carrier values untouched', () => {
    const rawUtf16 = `a\ud800${String.fromCodePoint(0x1f600)}\udfffz`;
    expect(unwrapCopilotItemId(wrapCopilotItemId(rawUtf16, 'rs_raw'))).toMatchObject({ kind: 'owned', value: rawUtf16 });

    const wrapped = wrapCopilotItemId('opaque', 'rs_upstream');
    const bytes = Uint8Array.from(atob(wrapped), char => char.charCodeAt(0));
    bytes[bytes.length - 1] ^= 1;
    const malformed = btoa(String.fromCharCode(...bytes));

    expect(unwrapCopilotItemId('not-a-carrier')).toEqual({ kind: 'foreign', value: 'not-a-carrier' });
    expect(unwrapCopilotItemId(malformed)).toEqual({ kind: 'foreign', value: malformed });
  });
});

test('shapes namespace descriptions, service_tier, image_generation, vision/initiator headers, and preserves canary', async () => {
  const run = await runResponsesStages({
    payload: {
      model: 'gpt-5.6-sol',
      service_tier: 'priority',
      input: [
        {
          type: 'additional_tools',
          role: 'developer',
          tools: [
            { type: 'namespace', name: 'functions', description: '', tools: [{ type: 'custom', name: 'exec', description: 'Execute.' }] },
            { type: 'image_generation' },
          ],
        },
        {
          type: 'function_call_output',
          call_id: 'call_1',
          output: [{ type: 'input_image', image_url: 'https://example.com/a.png', detail: 'auto' }],
        },
      ],
      tools: [
        { type: 'function', name: 'lookup', parameters: { type: 'object' }, strict: false },
        { type: 'web_search' },
        { type: 'image_generation', output_format: 'png' },
      ],
      tool_choice: { type: 'image_generation' },
    },
  });

  if (run.result.outcome.kind === 'stream') {
    await collectManagedStream(run.testHost.host, run.result.outcome.stream);
  }
  run.testHost.host.discard(run.call);
  run.testHost.host.close();
  await run.testHost.settle();

  const captured = run.getCaptured()!;
  assertEquals(run.result[PIPELINE_CANARY_KEY], 'responses-canary');
  assertEquals(getHeader(captured.headers, 'x-initiator'), 'agent');
  assertEquals(getHeader(captured.headers, 'copilot-vision-request'), 'true');
  assertEquals('service_tier' in captured.payload, false);
  assertEquals(captured.payload.tools?.map(t => t.type), ['function', 'web_search']);
  assertEquals(captured.payload.tool_choice, 'none');
  const additional = captured.payload.input[0];
  assert(additional.type === 'additional_tools');
  assertEquals(additional.tools, [{
    type: 'namespace',
    name: 'functions',
    description: 'Tools in the functions namespace.',
    tools: [{ type: 'custom', name: 'exec', description: 'Execute.' }],
  }]);
});

test('stripImageGeneration updates allowed_tools and auto fallback immutably', () => {
  const autoAllowed: CanonicalOpenAIResponsesPayload = {
    model: 'gpt-test',
    input: [{
      type: 'additional_tools',
      role: 'developer',
      tools: [{ type: 'image_generation' }, { type: 'function', name: 'lookup', parameters: {} }],
    }],
    tool_choice: { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'image_generation' }] },
  };
  const stripped = stripImageGeneration(autoAllowed);
  assertEquals(stripped.tool_choice, 'none');
  assertEquals(autoAllowed.tool_choice, { type: 'allowed_tools', mode: 'auto', tools: [{ type: 'image_generation' }] });
});

test('compress-images deduplicates within a request and reuses compressed WebP across cloned payloads independent of input object identity', async () => {
  let calls = 0;
  const processor: ImageProcessor = {
    compressToWebp: async () => {
      calls += 1;
      return new Uint8Array([1, 2, 3]);
    },
  };

  const payload: CanonicalOpenAIResponsesPayload = {
    model: 'gpt-5.6-sol',
    input: [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
          { type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail: 'auto' },
        ],
      },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [{ type: 'input_image', image_url: 'data:image/png;base64,BBBB', detail: 'high' }],
      },
    ],
  };

  const first = await runResponsesStages({ payload, imageProcessor: processor });
  if (first.result.outcome.kind === 'stream') await collectManagedStream(first.testHost.host, first.result.outcome.stream);
  first.testHost.host.discard(first.call);
  first.testHost.host.close();
  await first.testHost.settle();

  // Two unique data URLs across three targets → exactly two compress calls.
  assertEquals(calls, 2);
  const firstPayload = first.getCaptured()!.payload;

  // Pass a brand-new structuredClone of the compressed payload (different object identity!)
  // to the same ImageProcessor: must NOT re-encode the WebP output!
  const cloned = structuredClone(firstPayload);
  const second = await runResponsesStages({ payload: cloned, imageProcessor: processor });
  if (second.result.outcome.kind === 'stream') await collectManagedStream(second.testHost.host, second.result.outcome.stream);
  second.testHost.host.discard(second.call);
  second.testHost.host.close();
  await second.testHost.settle();

  assertEquals(calls, 2);

  // Sending a different image still compresses, and sending the same WebP to a model
  // with a stricter cap (gpt-4o) recompresses to honor the stricter cap.
  const stricter = await runResponsesStages({
    model: responsesModel('gpt-4o'),
    payload: structuredClone(firstPayload),
    imageProcessor: processor,
  });
  if (stricter.result.outcome.kind === 'stream') await collectManagedStream(stricter.testHost.host, stricter.result.outcome.stream);
  stricter.testHost.host.discard(stricter.call);
  stricter.testHost.host.close();
  await stricter.testHost.settle();

  assertEquals(calls, 3);
});

test('item-id-membrane normalizes recognized items, restores owned input ids, and rejects conflicting input ids cleanly', async () => {
  const input: CanonicalOpenAIResponsesInputItem[] = [
    { type: 'reasoning', id: 'rs_public', summary: [], encrypted_content: wrapCopilotItemId('reasoning state', 'rs_raw') },
    { type: 'program', id: 'cm_public', call_id: 'call_program', code: 'return 1', fingerprint: wrapCopilotItemId('program state', 'cm_raw') },
    {
      type: 'agent_message',
      id: 'amsg_public',
      author: 'a',
      recipient: 'b',
      content: [{ type: 'encrypted_content', encrypted_content: wrapCopilotItemId('one', 'amsg_raw') }],
    },
    { type: 'compaction', id: 'cmp_public', encrypted_content: wrapCopilotItemId('compact state', 'cmp_raw') },
    { type: 'reasoning', id: 'rs_foreign', summary: [], encrypted_content: 'foreign state' },
  ];

  const reasoningItem: OpenAIResponsesOutputItemEx = { type: 'reasoning', id: 'rs_upstream', summary: [], encrypted_content: 'opaque' };
  const fcItem: OpenAIResponsesOutputItemEx = { type: 'function_call', id: 'fc_raw', call_id: 'c1', name: 'f', arguments: '{}', status: 'completed' };

  const run = await runResponsesStages({
    payload: { model: 'gpt-5.6-sol', input },
    async *produceStream() {
      for (const frame of openaiResponsesResultToEvents(responseFixture([reasoningItem, fcItem]))) {
        if (frame.type === 'event') yield { ok: true, value: frame.event };
      }
    },
  });
  if (run.result.outcome.kind !== 'stream') throw new Error('expected stream');
  const collected = await collectManagedStream(run.testHost.host, run.result.outcome.stream);
  run.testHost.host.discard(run.call);
  run.testHost.host.close();
  await run.testHost.settle();

  // Input ids were restored to raw upstream ids
  expect(run.getCaptured()!.payload.input).toEqual([
    { type: 'reasoning', id: 'rs_raw', summary: [], encrypted_content: 'reasoning state' },
    { type: 'program', id: 'cm_raw', call_id: 'call_program', code: 'return 1', fingerprint: 'program state' },
    {
      type: 'agent_message',
      id: 'amsg_raw',
      author: 'a',
      recipient: 'b',
      content: [{ type: 'encrypted_content', encrypted_content: 'one' }],
    },
    { type: 'compaction', id: 'cmp_raw', encrypted_content: 'compact state' },
    { type: 'reasoning', id: 'rs_foreign', summary: [], encrypted_content: 'foreign state' },
  ]);

  expect(collected.ok).toBe(true);
  const completed = collected.items.find(e => e.type === 'response.completed');
  assert(completed?.type === 'response.completed');
  const [outReasoning, outFc] = completed.response.output;
  expect(outReasoning.id).toMatch(/^rs_[0-9a-f]{32}$/);
  assert(outReasoning.type === 'reasoning');
  expect(unwrapCopilotItemId(outReasoning.encrypted_content!)).toMatchObject({ kind: 'owned', value: 'opaque', id: 'rs_upstream' });
  expect(outFc.id).toMatch(/^fc_[0-9a-f]{32}$/);
  expect(JSON.stringify(collected.items)).not.toContain('"fc_raw"');

  // Conflicting owned ids on one input item return local 400 error without hitting terminal
  const conflict = await runResponsesStages({
    payload: {
      model: 'gpt-5.6-sol',
      input: [{
        type: 'agent_message',
        id: 'amsg_public',
        author: 'a',
        recipient: 'b',
        content: [
          { type: 'encrypted_content', encrypted_content: wrapCopilotItemId('one', 'amsg_one') },
          { type: 'encrypted_content', encrypted_content: wrapCopilotItemId('two', 'amsg_two') },
        ],
      }],
    },
  });
  conflict.testHost.host.discard(conflict.call);
  conflict.testHost.host.close();
  await conflict.testHost.settle();
  expect(conflict.getCaptured()).toBeUndefined();
  expect(conflict.result.http).toBeNull();
  expect(conflict.result.outcome.kind).toBe('error');
  if (conflict.result.outcome.kind !== 'error') throw new Error('expected error');
  expect(conflict.result.outcome.error.source).toBe('local');
  expect(conflict.result.outcome.error.status).toBe(400);
});

test('item-id-membrane uses open structural forwarding for unknown future output items and event envelopes without panicking', async () => {
  const knownMessage: OpenAIResponsesOutputItemEx = {
    type: 'message',
    id: 'msg_raw',
    status: 'in_progress',
    role: 'assistant',
    content: [],
  };
  const futureItem = {
    type: 'future_tool_call',
    id: 'ftc_raw_123',
    payload: { hello: 'future' },
  } as unknown as OpenAIResponsesOutputItemEx;
  const futureEnvelopeEvent = {
    type: 'response.future_envelope',
    item: { type: 'future_nested', id: 'nested_raw' },
    response: { extra: true },
  } as unknown as OpenAIResponsesStreamEventEx;
  const futureDeltaWithTrackedIndex = {
    type: 'response.future_delta',
    item_id: 'msg_raw',
    output_index: 0,
    delta: 'future-text',
  } as unknown as OpenAIResponsesStreamEventEx;
  const earlyOrphanDelta = {
    type: 'response.output_text.delta',
    item_id: 'orphan_raw',
    output_index: 99,
    content_index: 0,
    delta: 'before-added',
  } as unknown as OpenAIResponsesStreamEventEx;
  const shellCommandEvent: OpenAIResponsesStreamEventEx = {
    type: 'response.shell_call_command.delta',
    output_index: 0,
    command_index: 0,
    delta: 'echo hi',
  };

  const run = await runResponsesStages({
    payload: { model: 'gpt-5.6-sol', input: [] },
    async *produceStream() {
      yield { ok: true, value: earlyOrphanDelta };
      yield { ok: true, value: outputItemEvent('added', 0, knownMessage) };
      yield { ok: true, value: outputItemEvent('added', 1, futureItem) };
      yield { ok: true, value: futureEnvelopeEvent };
      yield { ok: true, value: futureDeltaWithTrackedIndex };
      yield { ok: true, value: shellCommandEvent };
      yield { ok: true, value: { type: 'response.completed', response: responseFixture([knownMessage, futureItem]) } };
    },
  });

  if (run.result.outcome.kind !== 'stream') throw new Error('expected stream');
  const collected = await collectManagedStream(run.testHost.host, run.result.outcome.stream);
  run.testHost.host.discard(run.call);
  run.testHost.host.close();
  await run.testHost.settle();

  expect(collected.ok).toBe(true);
  expect(run.testHost.errors).toEqual([]);
  expect(collected.items).toHaveLength(7);

  // Untracked orphan delta passed through verbatim without panicking
  expect(collected.items[0]).toEqual(earlyOrphanDelta);

  // Known message at index 0 received a randomized public id
  const addedKnown = collected.items[1];
  assert(addedKnown.type === 'response.output_item.added');
  expect(addedKnown.item.id).toMatch(/^msg_[0-9a-f]{32}$/);

  // Unknown future item at index 1 forwarded verbatim without panicking
  const addedFuture = collected.items[2];
  assert(addedFuture.type === 'response.output_item.added');
  expect(addedFuture.item).toEqual(futureItem);

  // Unknown future event envelope forwarded verbatim without panicking
  expect(collected.items[3]).toEqual(futureEnvelopeEvent);

  // Unknown scalar delta referencing tracked index 0 had its item_id rewritten
  expect((collected.items[4] as unknown as { item_id: string }).item_id).toBe(addedKnown.item.id);

  // Shell command event without item_id forwarded verbatim
  expect(collected.items[5]).toEqual(shellCommandEvent);

  // Completed response normalized index 0 and kept unknown future item at index 1 intact
  const completed = collected.items[6];
  assert(completed.type === 'response.completed');
  expect(completed.response.output[0].id).toBe(addedKnown.item.id);
  expect(completed.response.output[1]).toEqual(futureItem);
});

test('compaction item-id-membrane normalizes compaction items without touching retained messages', async () => {
  const space = withCanarySpace(copilotOperationFacts<'openaiResponsesCompact'>());
  const terminal = space.defineStage({
    name: 'test-compact-terminal',
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<CanonicalOpenAIResponsesPayload['input'] extends never ? never : import('@floway-dev/protocols/openai-responses').CanonicalOpenAIResponsesCompactPayload>(),
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
        [PIPELINE_CANARY_KEY]: required<unknown>(),
      },
    },
    execute: async () => withCanaryResponse({
      http: null,
      outcome: {
        kind: 'result',
        value: {
          id: 'resp_cmp',
          object: 'response.compaction',
          output: [
            { type: 'message', id: 'msg_retained', status: 'completed', role: 'assistant', content: [] },
            { type: 'context_compaction', id: 'cmp_raw', encrypted_content: 'compact state' },
          ],
        },
      } satisfies UpstreamOutcome<'openaiResponsesCompact'>,
    }, 'compact-canary'),
  });

  const pipeline = space.compose('test:compact-membrane', {
    entry: upstreamEntrySlots<'openaiResponsesCompact'>(),
    exit: withCanaryExit({
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
    }),
    stages: [createOpenAIResponsesItemIdMembraneStage('openaiResponsesCompact')],
    ending: terminal,
  });

  const testHost = createTestHostScope();
  const call = testHost.host.run(
    asEntry(pipeline),
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ kind: 'copilot' }),
      model: responsesModel(),
      payload: { model: 'gpt-5.6-sol', input: [] },
    },
    { services: stubUpstreamServices() },
  );
  const result = await call;
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  expect(result[PIPELINE_CANARY_KEY]).toBe('compact-canary');
  assert(result.outcome.kind === 'result');
  expect('id' in result.outcome.value.output[0] ? result.outcome.value.output[0].id : undefined).toBe('msg_retained');
  const compaction = result.outcome.value.output[1];
  assert(isOpenAIResponsesCompactionItem(compaction) && typeof compaction.encrypted_content === 'string');
  expect(compaction.id).toMatch(/^cmp_[0-9a-f]{32}$/);
  expect(unwrapCopilotItemId(compaction.encrypted_content)).toMatchObject({
    kind: 'owned',
    value: 'compact state',
    id: 'cmp_raw',
  });
});

test('responses whitespace guard yields terminal Err BEFORE discarding the remaining source stream', async () => {
  const events: string[] = [];
  let releaseTail!: () => void;
  const tailGate = new Promise<void>(resolve => { releaseTail = resolve; });

  const offendingDelta = '\n'.repeat(MAX_CONSECUTIVE_WHITESPACE + 1);
  const run = await runResponsesStages({
    payload: { model: 'gpt-5.6-sol', input: [] },
    async *produceStream() {
      events.push('source:yield-offending');
      yield {
        ok: true,
        value: {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_0',
          output_index: 0,
          delta: offendingDelta,
        } as OpenAIResponsesStreamEventEx,
      };
      events.push('source:pulled-for-drain');
      await tailGate;
      yield {
        ok: true,
        value: {
          type: 'response.function_call_arguments.delta',
          item_id: 'fc_0',
          output_index: 0,
          delta: '\n\n',
        } as OpenAIResponsesStreamEventEx,
      };
      events.push('source:drained-done');
    },
  });

  if (run.result.outcome.kind !== 'stream') throw new Error('expected stream');
  const cursor = run.testHost.host.read(run.result.outcome.stream);

  const first = await cursor.next();
  assert(!first.done && !first.value.ok);
  events.push('consumer:received-err');
  expect(first.value.error.kind).toBe('protocol');
  if (first.value.error.kind !== 'protocol') throw new Error('expected protocol error');
  expect(first.value.error.eventName).toBe('error');
  expect(first.value.error.event).toEqual({
    notification: {
      type: 'error',
      message: 'Tool call arguments contained excessive whitespace, indicating a degenerate response.',
      code: 'api_error',
    },
  });

  await Promise.resolve();
  expect(events).toEqual(['source:yield-offending', 'consumer:received-err']);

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

test('item-id-membrane normalizes response.failed terminal Err envelopes and guards malformed output elements without panicking', async () => {
  clearInProcessCopilotTokenCache();
  const upstreamRecord: UpstreamRecord = {
    id: 'up_copilot_failed_sse',
    kind: 'copilot',
    name: 'Copilot Failed SSE',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-03-15T00:00:00.000Z',
    updatedAt: '2026-03-15T00:00:00.000Z',
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
    config: {
      githubHost: 'github.com',
      githubToken: 'ghu_test',
      user: { id: 1, login: 't', name: null, avatar_url: '' },
    },
  };

  const sseBody =
    `event: response.output_item.added\ndata: ${JSON.stringify({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'reasoning', id: 'rs_raw', summary: [], encrypted_content: 'added trace' },
    })}\n\n`
    + `event: response.failed\ndata: ${JSON.stringify({
      type: 'response.failed',
      response: {
        id: 'resp_failed',
        object: 'response',
        model: 'gpt-5.6-sol',
        status: 'failed',
        output: [
          { type: 'reasoning', id: 'rs_raw', summary: [], encrypted_content: 'failed trace' },
          null,
          'malformed-output-entry',
        ],
        error: { code: 'server_error', message: 'failed mid-stream' },
        incomplete_details: null,
      },
    })}\n\n`;

  const entry = asEntry(copilotUpstreamPlugin.pipelines.openaiResponses!);
  const testHost = createTestHostScope();
  const call = testHost.host.run(
    entry,
    {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({
        id: upstreamRecord.id,
        kind: 'copilot',
        config: upstreamRecord.config,
      }),
      model: responsesModel('gpt-5.6-sol'),
      payload: { model: 'gpt-5.6-sol', input: [{ type: 'message', role: 'user', content: 'hi' }] },
    },
    {
      services: {
        repo: stubUpstreamRuntimeRepo({
          upstreams: {
            getById: async () => ({ ...upstreamRecord, version: 1 }),
            saveState: async () => {},
          },
        }),
        fetcher: async () => async url => {
          const pathname = new URL(url).pathname;
          if (pathname === '/copilot_internal/v2/token') {
            return jsonResponse({
              token: 'tok-failed-sse',
              expires_at: 4_102_444_800,
              refresh_in: 3600,
              endpoints: { api: 'https://api.individual.githubcopilot.com' },
            });
          }
          if (pathname === '/responses') return sseResponse(sseBody);
          throw new Error(`Unhandled url ${url}`);
        },
      },
    },
  );

  const result = await call;
  assert(result.outcome.kind === 'stream');
  const collected = await collectManagedStream(testHost.host, result.outcome.stream);
  testHost.host.discard(call);
  testHost.host.close();
  await testHost.settle();

  expect(testHost.errors).toEqual([]);
  expect(collected.ok).toBe(false);
  if (collected.ok) throw new Error('expected terminal Err');
  expect(collected.items).toHaveLength(1);
  const added = collected.items[0];
  assert(added.type === 'response.output_item.added');
  expect(added.item.id).toMatch(/^rs_[0-9a-f]{32}$/);

  expect(collected.error.kind).toBe('protocol');
  if (collected.error.kind !== 'protocol') throw new Error('expected protocol error');
  assert(isJsonObject(collected.error.event) && isJsonObject(collected.error.event.failed));
  const failedResponse = collected.error.event.failed.response;
  assert(isJsonObject(failedResponse) && Array.isArray(failedResponse.output));
  const firstOutput = failedResponse.output[0];
  assert(isJsonObject(firstOutput));
  expect(firstOutput.id).toBe(added.item.id);
  expect(typeof firstOutput.encrypted_content === 'string' && unwrapCopilotItemId(firstOutput.encrypted_content)).toMatchObject({
    kind: 'owned',
    value: 'failed trace',
    id: 'rs_raw',
  });
  expect(failedResponse.output[1]).toBeNull();
  expect(failedResponse.output[2]).toBe('malformed-output-entry');
});
