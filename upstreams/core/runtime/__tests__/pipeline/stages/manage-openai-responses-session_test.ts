import { describe, expect, it, vi } from 'vitest';

import {
  createAttemptRetentionController,
  type AttemptRetentionControl,
} from '../../../src/attempt-retention.ts';
import {
  operationOk,
  protocolError,
  rawError,
  type OpenAIResponsesAction,
  type OperationStreamError,
  type ProtocolOperationError,
  type ProtocolOperationResult,
} from '../../../src/index.ts';
import {
  WebSocketMessageTooLargeError,
  WebSocketStaleConnectionError,
  type UpstreamWebSocketService,
} from '../../../src/outbound-websocket.ts';
import {
  advanceUpstreamResponsesPrefixHashMany,
  advanceUpstreamResponsesPrefixStateMany,
  classifyOpenAIResponsesPreviousResponseMismatch,
  computeUpstreamResponsesPrefixSeed,
  createUpstreamResponsesPrefixState,
  finalizeUpstreamResponsesPrefixHash,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
  UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN,
} from '../../../src/pipeline/lib/openai-responses-session.ts';
import { protocolOpSpaces, upstreamSpace } from '../../../src/pipeline/space.ts';
import { createManageOpenAIResponsesSessionBranch } from '../../../src/pipeline/stages/manage-openai-responses-session.ts';
import type {
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from '../../../src/responses-session.ts';
import { stubIncrementalByteHasher } from '../../testing.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import { WebSocketUpgradeRejectedError } from '@floway-dev/http';
import {
  createLazyText,
  encodeBase64,
  type ExternalBlobRef,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  compose,
  createStream,
  defineTerminal,
  err,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  toOpenAIResponsesInputItem,
  writeValueToHashStream,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type IncrementalByteHasher,
  type IncrementalHashCheckpoint,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const TEST_SECRET_A = '11'.repeat(32);
const TEST_HASHER_A = stubIncrementalByteHasher(TEST_SECRET_A);

const hashCanonicalSequence = (hasher: IncrementalByteHasher, ...values: readonly unknown[]): string => {
  const stream = hasher.create();
  for (const value of values) writeValueToHashStream(value, stream);
  return stream.finalize();
};

const hashItem = (
  hasher: IncrementalByteHasher,
  seed: IncrementalHashCheckpoint,
  item: CanonicalOpenAIResponsesInputItem,
): string => advanceUpstreamResponsesPrefixHashMany(hasher, seed, [item]);

const createMemorySessionStore = (
  prefixHasher: IncrementalByteHasher = TEST_HASHER_A,
): UpstreamResponsesSessionStore & {
  readonly rows: Map<string, UpstreamResponsesSessionRecord>;
} => {
  const rows = new Map<string, UpstreamResponsesSessionRecord>();
  const key = (upstreamId: string, prefixHash: string) => `${upstreamId}\u0000${prefixHash}`;
  return {
    prefixHasher,
    rows,
    lookupLongestPrefix: async (upstreamId, candidateHashesDesc, nowMs) => {
      for (const prefixHash of candidateHashesDesc) {
        const row = rows.get(key(upstreamId, prefixHash));
        if (row !== undefined && row.expiresAt > nowMs) {
          return { prefixHash: row.prefixHash, responseId: row.responseId, expiresAt: row.expiresAt };
        }
      }
      return null;
    },
    upsert: async record => {
      const k = key(record.upstreamId, record.prefixHash);
      const existing = rows.get(k);
      if (existing === undefined || record.expiresAt >= existing.expiresAt) {
        rows.set(k, record);
      }
    },
    deleteAncestors: async (upstreamId, prefixHash) => {
      let current: string | null = prefixHash;
      let deleted = 0;
      const visited = new Set<string>();
      while (current !== null && !visited.has(current)) {
        visited.add(current);
        const k = key(upstreamId, current);
        const row = rows.get(k);
        if (row === undefined) break;
        rows.delete(k);
        deleted++;
        current = row.parentPrefixHash;
      }
      return deleted;
    },
  };
};

const makeEvents = (options: {
  readonly responseId: string;
  readonly output: readonly OpenAIResponsesOutputItemEx[];
  readonly store?: boolean;
  readonly truncation?: 'auto' | 'disabled';
  readonly previousResponseId?: string;
}): readonly OpenAIResponsesStreamEventEx[] => {
  const base: OpenAIResponsesResultEx = {
    id: options.responseId,
    object: 'response',
    model: 'gpt-test',
    status: 'in_progress',
    output: [],
    error: null,
    incomplete_details: null,
    ...(options.store !== undefined ? { store: options.store } : {}),
    ...(options.truncation !== undefined ? { truncation: options.truncation } : {}),
    ...(options.previousResponseId !== undefined ? { previous_response_id: options.previousResponseId } : {}),
  };
  return [
    { type: 'response.created', sequence_number: 0, response: base },
    ...options.output.map((item, index): OpenAIResponsesStreamEventEx => ({
      type: 'response.output_item.done',
      sequence_number: index + 1,
      output_index: index,
      item,
    })),
    {
      type: 'response.completed',
      sequence_number: options.output.length + 1,
      response: {
        ...base,
        status: 'completed',
        output: [...options.output],
      },
    },
  ];
};

const assistantText = (id: string, text: string): OpenAIResponsesOutputItemEx => ({
  type: 'message',
  id,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

describe('OpenAI Responses upstream-session helpers', () => {
  it('canonicalizes volatile fields, semantic function arguments, adjacent content parts, reasoning skips, and adjacent assistant messages', () => {
    const key = TEST_HASHER_A;
    const seed = computeUpstreamResponsesPrefixSeed(key, 'scope-default', 'gpt-5');

    const userStr: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: 'hello' };
    const userSplitParts: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: '' },
        { type: 'input_text', text: 'hel' },
        { type: 'input_text', text: 'lo' },
      ],
    };
    expect(hashItem(key, seed, userStr)).toBe(hashItem(key, seed, userSplitParts));

    // Cache-breakpoint metadata prevents plain-text coalescing across the part.
    const userWithBreakpoint = {
      type: 'message',
      role: 'user',
      content: [
        { type: 'input_text', text: 'hel', prompt_cache_breakpoint: { mode: 'explicit' } },
        { type: 'input_text', text: 'lo' },
      ],
    } as unknown as CanonicalOpenAIResponsesInputItem;
    expect(hashItem(key, seed, userWithBreakpoint)).not.toBe(hashItem(key, seed, userStr));

    const emptyStr: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'assistant', content: '' };
    const emptyArr: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'assistant', content: [] };
    expect(hashItem(key, seed, emptyStr)).toBe(hashItem(key, seed, emptyArr));

    const assistantOutput = toOpenAIResponsesInputItem({
      type: 'message',
      id: 'msg_server_1',
      role: 'assistant',
      status: 'completed',
      phase: 'final_answer',
      created_at: 1_700_000_000,
      incomplete_details: null,
      content: [{
        type: 'output_text',
        text: 'world',
        annotations: [{ type: 'url_citation', url: 'https://example.test', title: 'Ex', start_index: 0, end_index: 5 }],
        logprobs: [{ token: 'world', logprob: -0.1, bytes: [119], top_logprobs: [] }],
      }],
    } as unknown as OpenAIResponsesOutputItemEx)!;
    const assistantReplayStr: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'assistant',
      content: 'world',
    };
    const assistantInputText: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'input_text', text: 'wo' }, { type: 'output_text', text: 'rld' }],
    };
    expect(hashItem(key, seed, assistantOutput)).toBe(hashItem(key, seed, assistantReplayStr));
    expect(hashItem(key, seed, assistantOutput)).toBe(hashItem(key, seed, assistantInputText));

    const imgAuto: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_image', image_url: 'https://example.test/a.png', detail: 'auto' }],
    };
    const imgOmitted: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_image', image_url: 'https://example.test/a.png' }],
    };
    const imgHigh: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_image', image_url: 'https://example.test/a.png', detail: 'high' }],
    };
    expect(hashItem(key, seed, imgAuto)).toBe(hashItem(key, seed, imgOmitted));
    expect(hashItem(key, seed, imgAuto)).not.toBe(hashItem(key, seed, imgHigh));

    const fnPretty: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      id: 'fc_1',
      status: 'completed',
      call_id: 'call_1',
      name: 'lookup',
      arguments: '{ "b" : 2, "a" : 1 }',
      caller: null,
    } as CanonicalOpenAIResponsesInputItem;
    const fnCompactNullNs: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      call_id: 'call_1',
      name: 'lookup',
      arguments: '{"a":1,"b":2}',
      namespace: null,
    };
    const fnDifferentNs: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      call_id: 'call_1',
      name: 'lookup',
      arguments: '{"a":1,"b":2}',
      namespace: 'tools',
    };
    expect(hashItem(key, seed, fnPretty)).toBe(hashItem(key, seed, fnCompactNullNs));
    expect(hashItem(key, seed, fnPretty)).not.toBe(hashItem(key, seed, fnDifferentNs));

    // Malformed function arguments stream as `{ raw }` and stay disjoint from valid JSON `{ parsed }`.
    const malformedFnCall: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      call_id: 'call_bad',
      name: 'lookup',
      arguments: '{"unterminated":',
    };
    const seedTuple = [UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN, 'scope-default', 'gpt-5'];
    const expectedMalformedHash = hashCanonicalSequence(
      key,
      seedTuple,
      {
        arguments: { raw: '{"unterminated":' },
        call_id: 'call_bad',
        name: 'lookup',
        type: 'function_call',
      },
    );
    expect(hashItem(key, seed, malformedFnCall)).toBe(expectedMalformedHash);
    expect(hashItem(key, seed, malformedFnCall)).not.toBe(hashItem(key, seed, {
      ...malformedFnCall,
      arguments: JSON.stringify({ raw: '{"unterminated":' }),
    }));

    // Client-authored `function_call_output.output` strings stay verbatim (not JSON-parsed),
    // while `status: 'incomplete'` stays distinct from omitted/`'completed'`.
    const fcoPretty: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{ "ok" : true }',
      status: 'completed',
    };
    const fcoCompact: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{"ok":true}',
    };
    const fcoIncomplete: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call_output',
      call_id: 'call_1',
      output: '{ "ok" : true }',
      status: 'incomplete',
    };
    expect(hashItem(key, seed, fcoPretty)).not.toBe(hashItem(key, seed, fcoCompact));
    expect(hashItem(key, seed, fcoPretty)).not.toBe(hashItem(key, seed, fcoIncomplete));

    // `id` is stripped across non-reference items, while `item_reference.id` is preserved.
    const webSearchOutput = {
      type: 'web_search_call',
      id: 'ws_1',
      status: 'completed',
      action: { type: 'search', query: 'floway' },
      results: [{ title: 'Floway', url: 'https://example.test' }],
    } as unknown as CanonicalOpenAIResponsesInputItem;
    const webSearchReplayDifferentId = {
      type: 'web_search_call',
      id: 'ws_2',
      action: { type: 'search', query: 'floway' },
    } as unknown as CanonicalOpenAIResponsesInputItem;
    expect(hashItem(key, seed, webSearchOutput)).toBe(hashItem(key, seed, webSearchReplayDifferentId));
    expect(hashItem(key, seed, { type: 'item_reference', id: 'item_a' })).not.toBe(
      hashItem(key, seed, { type: 'item_reference', id: 'item_b' }),
    );

    // `reasoning` produces no record; adjacent assistant messages merge across skipped reasoning,
    // while adjacent user messages remain distinct.
    const reasoningItem: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      id: 'rs_1',
      status: 'completed',
      summary: [{ type: 'summary_text', text: 'thinking' }],
      encrypted_content: 'enc_aaa',
    };
    expect(advanceUpstreamResponsesPrefixHashMany(key, seed, [reasoningItem]))
      .toBe(key.finalize(seed));
    const withReasoningAndSplitAssistant = advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'user', content: 'q' },
      { type: 'message', role: 'assistant', content: 'Part 1. ' },
      reasoningItem,
      { type: 'message', role: 'assistant', content: 'Part 2.' },
    ]);
    const mergedAssistantNoReasoning = advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'user', content: 'q' },
      { type: 'message', role: 'assistant', content: 'Part 1. Part 2.' },
    ]);
    expect(withReasoningAndSplitAssistant).toBe(mergedAssistantNoReasoning);

    expect(advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'user', content: 'a' },
      { type: 'message', role: 'user', content: 'b' },
    ])).not.toBe(advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'user', content: 'ab' },
    ]));

    // Incremental prefix state merges assistant messages associatively across turn boundaries.
    const afterPrefill = advanceUpstreamResponsesPrefixStateMany(
      key,
      createUpstreamResponsesPrefixState(seed),
      [
        { type: 'message', role: 'user', content: 'q' },
        { type: 'message', role: 'assistant', content: 'Pre' },
      ],
    );
    const afterContinuation = finalizeUpstreamResponsesPrefixHash(
      key,
      advanceUpstreamResponsesPrefixStateMany(key, afterPrefill, [
        { type: 'message', role: 'assistant', content: 'fix' },
      ]),
    );
    expect(afterContinuation).toBe(advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'user', content: 'q' },
      { type: 'message', role: 'assistant', content: 'Prefix' },
    ]));

    // Merged assistant messages preserve key-order invariance across nested extra keys.
    const mergedExtraKeys = advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'assistant', content: 'A', a_pre: 0, extra: { b: 2, a: 1 }, s_mid: 1, z_post: 2 } as unknown as CanonicalOpenAIResponsesInputItem,
      { type: 'message', role: 'assistant', content: 'B', z_post: 2, s_mid: 1, extra: { a: 1, b: 2 }, a_pre: 0 } as unknown as CanonicalOpenAIResponsesInputItem,
    ]);
    const expectedMergedExtraHash = hashCanonicalSequence(
      key,
      seedTuple,
      {
        a_pre: 0,
        content: [{ text: 'AB', type: 'output_text' }],
        extra: { a: 1, b: 2 },
        role: 'assistant',
        s_mid: 1,
        type: 'message',
        z_post: 2,
      },
    );
    expect(mergedExtraKeys).toBe(expectedMergedExtraHash);

    expect(outputItemsToReplayableInputItems([
      {
        type: 'computer_call_output',
        id: 'cco_1',
        call_id: 'call_c1',
        output: { type: 'computer_screenshot' },
        status: 'failed',
      } as unknown as OpenAIResponsesOutputItemEx,
      assistantText('msg_1', 'done'),
    ])).toBeNull();

    expect(computeUpstreamResponsesPrefixSeed(key, 'scope-a', 'gpt-5')).not.toEqual(
      computeUpstreamResponsesPrefixSeed(key, 'scope-a', 'gpt-4.1'),
    );
    expect(computeUpstreamResponsesPrefixSeed(key, 'scope-a', 'gpt-5')).not.toEqual(
      computeUpstreamResponsesPrefixSeed(key, 'scope-b', 'gpt-5'),
    );

    // Multi-record self-delimiting canonical value framing matches flat concatenated hashing.
    const largeText = `${'prefix-leaf-'.repeat(40)}中文🚀`;
    const userItem: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: largeText };
    const assistantItem: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'assistant', content: 'ok' };
    const actualPrefixHash = advanceUpstreamResponsesPrefixHashMany(key, seed, [userItem, assistantItem]);
    const expectedFlatHash = hashCanonicalSequence(
      key,
      seedTuple,
      { content: [{ text: largeText, type: 'input_text' }], role: 'user', type: 'message' },
      { content: [{ text: 'ok', type: 'output_text' }], role: 'assistant', type: 'message' },
    );
    expect(actualPrefixHash).toBe(expectedFlatHash);
  });

  it('caps prefix scan to the last 4 non-reasoning boundaries and cuts after trailing reasoning', () => {
    const items: CanonicalOpenAIResponsesInputItem[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      items.push({ type: 'message', role: 'user', content: `u${turn}` });
      items.push({ type: 'message', role: 'assistant', content: `a${turn}` });
    }
    items.push({ type: 'message', role: 'user', content: 'u7' });

    const key = TEST_HASHER_A;
    const seed = computeUpstreamResponsesPrefixSeed(key, 'scope-default', 'gpt-5');
    const scan = scanOpenAIResponsesPrefixCandidates(key, seed, items);
    expect(scan.candidatesDesc.map(c => c.splitIndex)).toEqual([12, 10, 8, 6]);
    expect(scan.hashedThroughIndex).toBe(12);
    expect(finalizeUpstreamResponsesPrefixHash(key, scan.stateAtHashedThrough))
      .toBe(advanceUpstreamResponsesPrefixHashMany(key, seed, items.slice(0, 12)));
    expect(scan.candidatesDesc[0]!.prefixHash).toBe(finalizeUpstreamResponsesPrefixHash(key, scan.stateAtHashedThrough));

    // A reasoning-only run produces no candidate boundary; trailing reasoning after
    // an assistant message is included inside the cut (`splitIndex = 3`).
    const reasoningOnlyScan = scanOpenAIResponsesPrefixCandidates(key, seed, [
      { type: 'message', role: 'user', content: 'u1' },
      { type: 'reasoning', summary: [], encrypted_content: 'enc_only' },
      { type: 'message', role: 'user', content: 'u2' },
    ]);
    expect(reasoningOnlyScan.candidatesDesc).toEqual([]);

    const trailingReasoningScan = scanOpenAIResponsesPrefixCandidates(key, seed, [
      { type: 'message', role: 'user', content: 'u1' },
      { type: 'message', role: 'assistant', content: 'a1' },
      { type: 'reasoning', summary: [], encrypted_content: 'enc_trail' },
      { type: 'message', role: 'user', content: 'u2' },
    ]);
    expect(trailingReasoningScan.candidatesDesc).toEqual([
      {
        splitIndex: 3,
        prefixHash: advanceUpstreamResponsesPrefixHashMany(key, seed, [
          { type: 'message', role: 'user', content: 'u1' },
          { type: 'message', role: 'assistant', content: 'a1' },
        ]),
      },
    ]);
  });

  it('classifies previous_response_id mismatch vs unsupported errors without false positives on unrelated errors', () => {
    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Previous response with id 'resp_1' not found.",
          type: 'invalid_request_error',
          param: 'previous_response_id',
          code: 'previous_response_not_found',
        },
      }).error,
    )).toBe('not_found');

    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Response with id 'resp_123' not found.",
          type: 'invalid_request_error',
          param: null,
          code: 'not_found',
        },
      }).error,
    )).toBe('not_found');

    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: 'Invalid previous_response_id',
          type: 'invalid_request_error',
          param: null,
        },
      }).error,
    )).toBe('not_found');

    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Unsupported parameter: 'previous_response_id'",
          type: 'invalid_request_error',
          param: null,
          code: 'unsupported_parameter',
        },
      }).error,
    )).toBe('unsupported');

    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        type: 'error' as const,
        message: "Previous response with id 'resp_abc' not found.",
      }).error,
    )).toBe('not_found');

    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(404, { error: { message: 'Not Found', type: 'not_found_error' } }).error,
    )).toBe('none');
    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      protocolError(429, { error: { message: 'Rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }).error,
    )).toBe('none');
    expect(classifyOpenAIResponsesPreviousResponseMismatch(
      rawError({ status: 400, headers: [] }, { kind: 'text', text: 'bad' }).error,
    )).toBe('none');
  });
});

describe('createManageOpenAIResponsesSessionBranch (HTTP session mode)', () => {
  type Handler = (payload: CanonicalOpenAIResponsesPayload<TextValue>) =>
    | { readonly kind: 'events'; readonly events: readonly OpenAIResponsesStreamEventEx[] }
    | { readonly kind: 'error'; readonly error: ProtocolOperationError<'openaiResponses'> };

  const makeHarness = (options: {
    readonly retentionSeconds?: number;
    readonly resolveScopeKey?: (upstream: ReturnType<typeof stubUpstreamSnapshot>) => string;
    readonly handler: Handler;
  }) => {
    const seenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const terminal = defineTerminal({
      name: 'test:upstream:terminal',
      request: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
      response: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
      execute: async (req, scope) => {
        seenPayloads.push(structuredClone(req.payload));
        const handled = options.handler(req.payload);
        if (handled.kind === 'error') {
          return { response: err(handled.error) };
        }
        const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          for (const event of handled.events) yield ok(event);
        })());
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
        };
      },
    });

    const unreachableWsSub = compose({
      name: 'test:openai-responses:ws-unreachable',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: {
        upstream: required,
        model: required,
        payload: required,
        action: required,
        'outbound.ws.connectionKey': required,
      },
      response: { response: required },
      stages: [
        defineTerminal({
          name: 'test:openai-responses:ws-unreachable:terminal',
          request: {},
          response: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
          execute: async () => { throw new Error('WebSocket branch disabled'); },
        }),
      ],
    });
    const httpSub = compose({
      name: 'test:openai-responses:http',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: {
        upstream: required,
        model: required,
        payload: required,
        action: required,
      },
      response: { response: required },
      stages: [terminal],
    });

    const pipeline = compose({
      name: 'test:openai-responses:session',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: {
        upstream: required,
        model: required,
        payload: required,
        action: required,
      },
      response: {
        response: required,
      },
      stages: [
        createManageOpenAIResponsesSessionBranch({
          name: 'test:openai-responses:manage-session',
          resolveRetentionSeconds: () => options.retentionSeconds ?? 3600,
          resolveScopeKey: ({ upstream: snapshot }) =>
            options.resolveScopeKey
              ? options.resolveScopeKey(snapshot)
              : String((snapshot.config as { scope?: string }).scope ?? 'scope-default'),
          resolveWebSocketEnabled: () => false,
        }).to({ ws: unreachableWsSub, http: httpSub }),
      ],
    });

    const upstream = stubUpstreamSnapshot({ id: 'up_1', version: 1, config: { scope: 'scope-default' } });
    const model = stubUpstreamModel({ upstreamModelId: 'gpt-test-wire' });

    const invoke = async (
      payload: CanonicalOpenAIResponsesPayload,
      store: UpstreamResponsesSessionStore | undefined,
      invokeOptions: {
        readonly scope?: string;
        readonly action?: OpenAIResponsesAction;
      } = {},
    ): Promise<readonly Result<OpenAIResponsesStreamEventEx, OperationStreamError>[]> => {
      const collected: Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] = [];
      const activeUpstream = invokeOptions.scope === undefined
        ? upstream
        : stubUpstreamSnapshot({ id: 'up_1', version: 1, config: { scope: invokeOptions.scope } });
      await runPipeline(
        pipeline,
        {
          upstream: activeUpstream,
          model,
          payload,
          action: invokeOptions.action ?? 'generate',
        },
        stubUpstreamServices(store !== undefined ? { responsesSession: store } : {}),
        {
          onResponse: async (res, host) => {
            if (res.response.ok) {
              for await (const item of host.open(res.response.value.body)) {
                collected.push(item);
              }
            }
          },
        },
      );
      return collected;
    };

    return { invoke, seenPayloads, upstream, model };
  };

  it('chains turns, decouples store:false read from write, bypasses compact actions, and passes through when disabled', async () => {
    const store = createMemorySessionStore();
    let turn = 0;
    const { invoke, seenPayloads } = makeHarness({
      handler: payload => {
        turn++;
        return {
          kind: 'events',
          events: makeEvents({
            responseId: `resp_${turn}`,
            output: [assistantText(`msg_${turn}`, `Reply ${turn}`)],
            ...(payload.previous_response_id != null ? { previousResponseId: payload.previous_response_id } : {}),
          }),
        };
      },
    });

    await invoke({ input: [{ type: 'message', role: 'user', content: 'Hello' }] }, store);
    expect(seenPayloads[0]!.previous_response_id).toBeUndefined();

    await invoke({
      store: false,
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'Second' },
      ],
    }, store);
    expect(seenPayloads[1]!.previous_response_id).toBe('resp_1');
    expect(seenPayloads[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'Second' }]);

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'Second' },
        { type: 'message', role: 'assistant', content: 'Reply 2' },
        { type: 'message', role: 'user', content: 'Third' },
      ],
    }, store);
    expect(seenPayloads[2]!.previous_response_id).toBe('resp_1');
    expect(seenPayloads[2]!.input).toEqual([
      { type: 'message', role: 'user', content: 'Second' },
      { type: 'message', role: 'assistant', content: 'Reply 2' },
      { type: 'message', role: 'user', content: 'Third' },
    ]);

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'Second' },
        { type: 'message', role: 'assistant', content: 'Reply 2' },
        { type: 'message', role: 'user', content: 'Third' },
        { type: 'message', role: 'assistant', content: 'Reply 3' },
        { type: 'message', role: 'user', content: 'Fourth' },
      ],
    }, store);
    expect(seenPayloads[3]!.previous_response_id).toBe('resp_3');
    expect(seenPayloads[3]!.input).toEqual([{ type: 'message', role: 'user', content: 'Fourth' }]);

    const rowsBeforeCompact = store.rows.size;
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'Compact action' },
      ],
    }, store, { action: 'compact' });
    expect(seenPayloads[4]!.previous_response_id).toBeUndefined();
    expect(store.rows.size).toBe(rowsBeforeCompact);

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'No store passed' },
      ],
    }, undefined);
    expect(seenPayloads[5]!.previous_response_id).toBeUndefined();

    const disabled = makeHarness({
      retentionSeconds: 0,
      handler: () => ({ kind: 'events', events: makeEvents({ responseId: 'resp_off', output: [assistantText('m', 'Off')] }) }),
    });
    await disabled.invoke({
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'Disabled retention' },
      ],
    }, store);
    expect(disabled.seenPayloads[0]!.previous_response_id).toBeUndefined();
  });

  it('enforces write guards, compaction root rules, scope-key isolation, and mismatch cascade/suppression', async () => {
    const store = createMemorySessionStore();
    let mode:
      | 'normal'
      | 'echo_store_false'
      | 'echo_truncation_auto'
      | 'reasoning_only'
      | 'split_with_reasoning'
      | 'not_found'
      | 'unsupported'
      | 'retained_compaction'
      | 'assistant_before_compaction' = 'normal';
    let callNum = 0;

    const { invoke, seenPayloads, upstream, model } = makeHarness({
      handler: payload => {
        callNum++;
        if (mode === 'not_found' && payload.previous_response_id !== undefined) {
          mode = 'normal';
          return {
            kind: 'error',
            error: protocolError(400, {
              error: {
                message: `Previous response '${payload.previous_response_id}' not found.`,
                type: 'invalid_request_error',
                param: 'previous_response_id',
                code: 'previous_response_not_found',
              },
            }).error,
          };
        }
        if (mode === 'unsupported' && payload.previous_response_id !== undefined) {
          return {
            kind: 'error',
            error: protocolError(400, {
              error: {
                message: "Unsupported parameter: 'previous_response_id'",
                type: 'invalid_request_error',
                param: null,
                code: 'unsupported_parameter',
              },
            }).error,
          };
        }
        if (mode === 'retained_compaction') {
          return {
            kind: 'events',
            events: makeEvents({
              responseId: `resp_rc_${callNum}`,
              output: [
                {
                  type: 'message',
                  id: `msg_u_${callNum}`,
                  role: 'user',
                  status: 'completed',
                  content: [{ type: 'input_text', text: 'Retained user' }],
                } as unknown as OpenAIResponsesOutputItemEx,
                { type: 'compaction', id: `cmp_${callNum}`, encrypted_content: 'cmp_blob_retained' },
                assistantText(`msg_a_${callNum}`, 'After retained'),
              ],
            }),
          };
        }
        if (mode === 'assistant_before_compaction') {
          return {
            kind: 'events',
            events: makeEvents({
              responseId: `resp_abc_${callNum}`,
              output: [
                {
                  type: 'function_call',
                  id: `fc_${callNum}`,
                  call_id: `call_${callNum}`,
                  name: 'lookup',
                  arguments: '{}',
                  status: 'completed',
                },
                { type: 'compaction', id: `cmp_abc_${callNum}`, encrypted_content: 'cmp_blob_mid_turn' },
                assistantText(`msg_abc_${callNum}`, 'After mid-turn'),
              ],
            }),
          };
        }
        if (mode === 'reasoning_only') {
          return {
            kind: 'events',
            events: makeEvents({
              responseId: `resp_ro_${callNum}`,
              output: [{ type: 'reasoning', id: `rs_only_${callNum}`, summary: [], encrypted_content: 'enc_only' }],
            }),
          };
        }
        if (mode === 'split_with_reasoning') {
          return {
            kind: 'events',
            events: makeEvents({
              responseId: `resp_split_${callNum}`,
              output: [
                assistantText(`msg_s1_${callNum}`, 'Step 1. '),
                { type: 'reasoning', id: `rs_mid_${callNum}`, summary: [], encrypted_content: 'enc_mid' },
                assistantText(`msg_s2_${callNum}`, 'Step 2.'),
              ],
            }),
          };
        }
        return {
          kind: 'events',
          events: makeEvents({
            responseId: `resp_${callNum}`,
            output: [assistantText(`msg_${callNum}`, `R${callNum}`)],
            ...(mode === 'echo_store_false' ? { store: false } : {}),
            ...(mode === 'echo_truncation_auto' ? { truncation: 'auto' } : {}),
          }),
        };
      },
    });

    await invoke({ truncation: 'auto', input: [{ type: 'message', role: 'user', content: 'T-auto' }] }, store);
    await invoke({ background: true, input: [{ type: 'message', role: 'user', content: 'T-bg' }] }, store);
    mode = 'echo_store_false';
    await invoke({ input: [{ type: 'message', role: 'user', content: 'T-nostore' }] }, store);
    mode = 'reasoning_only';
    await invoke({ input: [{ type: 'message', role: 'user', content: 'T-ro' }] }, store);
    mode = 'normal';
    await invoke({ conversation: 'conv_1', input: [{ type: 'message', role: 'user', content: 'T-conv' }] }, store);
    await invoke({
      previous_response_id: 'resp_external_1',
      input: [{ type: 'message', role: 'user', content: 'T-ext-prev' }],
    }, store);
    expect(seenPayloads.at(-1)!.previous_response_id).toBe('resp_external_1');
    expect(store.rows.size).toBe(0);

    // Upstreams such as LM Studio unconditionally echo `truncation: 'auto'` even
    // when the request did not ask for it; persistence stays gated on the request.
    mode = 'echo_truncation_auto';
    const echoedTruncTurn = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'T-resp-trunc' }] }, store);
    mode = 'normal';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'T-resp-trunc' },
        { type: 'message', role: 'assistant', content: `R${echoedTruncTurn}` },
        { type: 'message', role: 'user', content: 'T-resp-trunc-2' },
      ],
    }, store);
    expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_${echoedTruncTurn}`);
    expect(seenPayloads.at(-1)!.input).toEqual([{ type: 'message', role: 'user', content: 'T-resp-trunc-2' }]);
    store.rows.clear();

    mode = 'split_with_reasoning';
    const splitTurn = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Split prompt' }] }, store, { scope: 'scope-split' });
    mode = 'normal';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Split prompt' },
        { type: 'message', role: 'assistant', content: 'Step 1. Step 2.' },
        { type: 'message', role: 'user', content: 'Merged follow-up' },
      ],
    }, store, { scope: 'scope-split' });
    expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_split_${splitTurn}`);
    expect(seenPayloads.at(-1)!.input).toEqual([{ type: 'message', role: 'user', content: 'Merged follow-up' }]);

    await invoke({ input: [{ type: 'message', role: 'user', content: 'Scoped prompt' }] }, store, { scope: 'scope-a' });
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Scoped prompt' },
        { type: 'message', role: 'assistant', content: `R${callNum}` },
        { type: 'message', role: 'user', content: 'Other scope' },
      ],
    }, store, { scope: 'scope-b' });
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    const scopeATurn1Reply = `R${callNum - 1}`;
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Scoped prompt' },
        { type: 'message', role: 'assistant', content: scopeATurn1Reply },
        { type: 'message', role: 'user', content: 'Turn 2' },
      ],
    }, store, { scope: 'scope-a' });
    const scopeATurn2Reply = `R${callNum}`;
    expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_${callNum - 2}`);

    mode = 'not_found';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Scoped prompt' },
        { type: 'message', role: 'assistant', content: scopeATurn1Reply },
        { type: 'message', role: 'user', content: 'Turn 2' },
        { type: 'message', role: 'assistant', content: scopeATurn2Reply },
        { type: 'message', role: 'user', content: 'Turn 3' },
      ],
    }, store, { scope: 'scope-a' });
    expect(seenPayloads.at(-2)!.previous_response_id).toBe(`resp_${callNum - 2}`);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();
    expect(seenPayloads.at(-1)!.input).toHaveLength(5);

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Scoped prompt' },
        { type: 'message', role: 'assistant', content: scopeATurn1Reply },
        { type: 'message', role: 'user', content: 'Branch after cascade' },
      ],
    }, store, { scope: 'scope-a' });
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    const unsupTurn1 = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Unsup 1' }] }, store, { scope: 'scope-u' });
    mode = 'unsupported';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Unsup 1' },
        { type: 'message', role: 'assistant', content: `R${unsupTurn1}` },
        { type: 'message', role: 'user', content: 'Unsup 2' },
      ],
    }, store, { scope: 'scope-u' });
    const countAfterUnsup2 = seenPayloads.length;
    const unsup2Reply = `R${callNum}`;
    mode = 'normal';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Unsup 1' },
        { type: 'message', role: 'assistant', content: `R${unsupTurn1}` },
        { type: 'message', role: 'user', content: 'Unsup 2' },
        { type: 'message', role: 'assistant', content: unsup2Reply },
        { type: 'message', role: 'user', content: 'Unsup 3' },
      ],
    }, store, { scope: 'scope-u' });
    expect(seenPayloads).toHaveLength(countAfterUnsup2 + 1);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    mode = 'retained_compaction';
    const retainedTurn = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Trigger retained compaction' }] }, store, { scope: 'scope-c' });
    mode = 'normal';
    await invoke({
      input: [
        { type: 'compaction', encrypted_content: 'cmp_blob_retained' },
        { type: 'message', role: 'assistant', content: 'After retained' },
        { type: 'message', role: 'user', content: 'Missing retained user' },
      ],
    }, store, { scope: 'scope-c' });
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Retained user' },
        { type: 'compaction', encrypted_content: 'cmp_blob_retained' },
        { type: 'message', role: 'assistant', content: 'After retained' },
        { type: 'message', role: 'user', content: 'Follow up with retained user' },
      ],
    }, store, { scope: 'scope-c' });
    expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_rc_${retainedTurn}`);
    expect(seenPayloads.at(-1)!.input).toEqual([{ type: 'message', role: 'user', content: 'Follow up with retained user' }]);

    mode = 'assistant_before_compaction';
    const midTurn = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Trigger mid-turn' }] }, store, { scope: 'scope-e' });
    mode = 'normal';
    await invoke({
      input: [
        { type: 'function_call', call_id: `call_${midTurn}`, name: 'lookup', arguments: '{}' },
        { type: 'compaction', encrypted_content: 'cmp_blob_mid_turn' },
        { type: 'message', role: 'assistant', content: 'After mid-turn' },
        { type: 'message', role: 'user', content: 'Must skip' },
      ],
    }, store, { scope: 'scope-e' });
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    const triggerTurn = callNum + 1;
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Before trigger' },
        { type: 'compaction_trigger' },
      ],
    }, store, { scope: 'scope-d' });
    const triggerSeed = computeUpstreamResponsesPrefixSeed(store.prefixHasher, 'scope-d', model.upstreamModelId);
    const unmatchableTriggerHash = advanceUpstreamResponsesPrefixHashMany(store.prefixHasher, triggerSeed, [
      { type: 'message', role: 'user', content: 'Before trigger' },
      { type: 'compaction_trigger' },
      { type: 'message', role: 'assistant', content: `R${triggerTurn}` },
    ]);
    expect(await store.lookupLongestPrefix(upstream.id, [unmatchableTriggerHash], 0)).toBeNull();
  });

  it('produces exact same v3 prefix_hash for LazyText blobs (base64 data URLs, wrapped UTF-8, and assistant parts) as flat strings', () => {
    const key = TEST_HASHER_A;
    const seed = computeUpstreamResponsesPrefixSeed(key, 'scope-lazy', 'gpt-5');

    const pngBytes = new Uint8Array(40 * 1024);
    for (let i = 0; i < pngBytes.length; i++) pngBytes[i] = (i * 43 + 7) & 0xff;
    const pngBase64 = encodeBase64(pngBytes);
    const imgBlob: ExternalBlobRef = {
      fileKey: 'blobs/png-1.bin',
      encoding: 'base64-binary',
      rawByteLength: pngBytes.byteLength,
      textByteLength: pngBase64.length,
      jsonEscapedByteLength: pngBase64.length,
      textHash: pngBase64,
    };

    const utf8Text = `Line 1 "quoted" \\ slash\nLine 2\t中文😀\r\n${'segment-'.repeat(5_000)}`;
    const utf8BytesLen = new TextEncoder().encode(utf8Text).byteLength;
    const utf8Blob: ExternalBlobRef = {
      fileKey: 'blobs/utf8-1.txt',
      encoding: 'utf8',
      rawByteLength: utf8BytesLen,
      textByteLength: utf8BytesLen,
      jsonEscapedByteLength: new TextEncoder().encode(JSON.stringify(utf8Text).slice(1, -1)).byteLength,
      textHash: utf8Text,
    };

    const lazyDataUrl = createLazyText([
      { kind: 'inline', text: 'data:image/png;base64,' },
      { kind: 'blob', blob: imgBlob },
    ]);
    const lazyWrappedToolText = createLazyText([
      { kind: 'inline', text: '<external_tool>' },
      { kind: 'blob', blob: utf8Blob },
      { kind: 'inline', text: '</external_tool>' },
    ]);
    const lazyAssistantText = createLazyText([
      { kind: 'blob', blob: utf8Blob },
    ]);

    const flatItems: CanonicalOpenAIResponsesInputItem[] = [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` },
          { type: 'input_text', text: `<external_tool>${utf8Text}</external_tool>` },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Prefix: ' },
          { type: 'output_text', text: utf8Text },
          { type: 'output_text', text: utf8Text, prompt_cache_breakpoint: { mode: 'explicit' } },
        ],
      } as unknown as CanonicalOpenAIResponsesInputItem,
      {
        type: 'message',
        role: 'assistant',
        content: ' tail',
      },
    ];

    const lazyItems: CanonicalOpenAIResponsesInputItem<TextValue>[] = [
      {
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_image', image_url: lazyDataUrl },
          { type: 'input_text', text: lazyWrappedToolText },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'output_text', text: 'Prefix: ' },
          { type: 'output_text', text: lazyAssistantText },
          { type: 'output_text', text: lazyAssistantText, prompt_cache_breakpoint: { mode: 'explicit' } },
        ],
      } as unknown as CanonicalOpenAIResponsesInputItem<TextValue>,
      {
        type: 'message',
        role: 'assistant',
        content: ' tail',
      },
    ];

    const flatHash = advanceUpstreamResponsesPrefixHashMany(key, seed, flatItems);
    const lazyHash = advanceUpstreamResponsesPrefixHashMany(key, seed, lazyItems);
    expect(lazyHash).toBe(flatHash);

    const flatScan = scanOpenAIResponsesPrefixCandidates(key, seed, [
      ...flatItems,
      { type: 'message', role: 'user', content: 'next turn' },
    ]);
    const lazyScan = scanOpenAIResponsesPrefixCandidates(key, seed, [
      ...lazyItems,
      { type: 'message', role: 'user', content: 'next turn' },
    ]);
    expect(lazyScan.candidatesDesc).toEqual(flatScan.candidatesDesc);
  });
});

describe('createManageOpenAIResponsesSessionBranch', () => {
  type ArmOutcome =
    | { readonly kind: 'events'; readonly events: readonly OpenAIResponsesStreamEventEx[] }
    | { readonly kind: 'error'; readonly error: ProtocolOperationError<'openaiResponses'> };

  interface RecordedCall {
    readonly transport: 'ws' | 'http';
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  }

  const createInMemoryWsService = () => {
    let generation = 1;
    let activeKey: string | null = null;
    let localState: object | null = null;
    const cooldowns = new Map<string, number>();
    const discards: { readonly key: string; readonly reason?: unknown }[] = [];
    const clearedLocal: string[] = [];

    const service: UpstreamWebSocketService = {
      peekState: key => (activeKey === key ? localState : null),
      activeGeneration: key => (activeKey === key ? generation : null),
      isHttpFallbackCoolingDown: key => (cooldowns.get(key) ?? 0) > Date.now(),
      markHttpFallbackCooldown: (key, ms) => { cooldowns.set(key, Date.now() + ms); },
      acquire: async () => { throw new Error('unused in branch unit test'); },
      setState: (gen, state) => {
        if (gen === generation) localState = state;
      },
      clearState: key => {
        clearedLocal.push(key);
        if (activeKey === key) localState = null;
      },
      discardActive: async (key, reason) => {
        discards.push({ key, ...(reason !== undefined ? { reason } : {}) });
        if (activeKey === key) {
          activeKey = null;
          localState = null;
          generation++;
        }
      },
    };

    return {
      service,
      activateSocket: (key: string) => {
        if (activeKey !== key) {
          activeKey = key;
          localState = null;
          generation++;
        }
      },
      currentLocal: () => localState as { readonly responseId: string; readonly durable: boolean } | null,
      discards,
      clearedLocal,
      cooldowns,
    };
  };

  const makeBranchHarness = (options: {
    readonly retentionSeconds?: number;
    readonly wsEnabled?: boolean;
    readonly onWs: (payload: CanonicalOpenAIResponsesPayload<TextValue>, callIndex: number) => ArmOutcome;
    readonly onHttp: (payload: CanonicalOpenAIResponsesPayload<TextValue>, callIndex: number) => ArmOutcome;
  }) => {
    const calls: RecordedCall[] = [];
    const upstream = stubUpstreamSnapshot({ id: 'up_1', version: 1 });
    const model = stubUpstreamModel({ upstreamModelId: 'gpt-5-wire' });
    const scopeKey = 'scope-branch';
    const connectionKey = JSON.stringify([upstream.id, upstream.version, scopeKey]);
    const egress = createInMemoryWsService();

    const runArm = (
      transport: 'ws' | 'http',
      payload: CanonicalOpenAIResponsesPayload<TextValue>,
      scope: Parameters<typeof createStream>[0],
    ) => {
      const index = calls.length;
      calls.push({ transport, payload: structuredClone(payload) });
      const handled = transport === 'ws' ? options.onWs(payload, index) : options.onHttp(payload, index);
      if (handled.kind === 'error') {
        return { response: err(handled.error) };
      }
      const stream = createStream<Result<OpenAIResponsesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
        for (const event of handled.events) yield ok(event);
      })());
      return {
        response: operationOk({ status: 200, headers: [['content-type', 'text/event-stream']] }, stream),
      };
    };

    const wsSub = compose({
      name: 'test:branch:ws-sub',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: {
        upstream: required,
        model: required,
        payload: required,
        action: required,
        'outbound.ws.connectionKey': required,
      },
      response: { response: required },
      stages: [
        defineTerminal({
          name: 'test:branch:ws',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
            'outbound.ws.connectionKey': required<string>(),
          },
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (req, scope) => {
            expect(req['outbound.ws.connectionKey']).toBe(connectionKey);
            egress.activateSocket(req['outbound.ws.connectionKey']);
            return runArm('ws', req.payload, scope);
          },
        }),
      ],
    });
    const httpSub = compose({
      name: 'test:branch:http-sub',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: { upstream: required, model: required, payload: required, action: required },
      response: { response: required },
      stages: [
        defineTerminal({
          name: 'test:branch:http',
          request: {
            payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          },
          response: {
            response: required<ProtocolOperationResult<'openaiResponses'>>(),
          },
          execute: async (req, scope) => runArm('http', req.payload, scope),
        }),
      ],
    });

    const pipeline = compose({
      name: 'test:branch:root',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: { upstream: required, model: required, payload: required, action: required },
      response: { response: required },
      stages: [
        createManageOpenAIResponsesSessionBranch({
          name: 'test:branch:manage-session',
          resolveRetentionSeconds: () => options.retentionSeconds ?? 3600,
          resolveScopeKey: () => scopeKey,
          resolveWebSocketEnabled: () => options.wsEnabled ?? true,
        }).to({ ws: wsSub, http: httpSub }),
      ],
    });

    const invoke = async (
      payload: CanonicalOpenAIResponsesPayload,
      store: UpstreamResponsesSessionStore,
      invokeOpts: {
        readonly withWsService?: boolean;
        readonly action?: OpenAIResponsesAction;
        readonly signal?: AbortSignal;
        readonly attemptRetention?: AttemptRetentionControl;
        readonly onEvent?: (event: OpenAIResponsesStreamEventEx) => void;
      } = {},
    ) => {
      const collected: Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] = [];
      let outcome!: ProtocolOperationResult<'openaiResponses'>;
      await runPipeline(
        pipeline,
        { upstream, model, payload, action: invokeOpts.action ?? 'generate' },
        stubUpstreamServices({
          responsesSession: store,
          ...(invokeOpts.withWsService !== false ? { ws: egress.service } : {}),
          ...(invokeOpts.attemptRetention !== undefined ? { attemptRetention: invokeOpts.attemptRetention } : {}),
        }),
        {
          ...(invokeOpts.signal !== undefined ? { signal: invokeOpts.signal } : {}),
          onResponse: async (res, host) => {
            outcome = res.response;
            if (res.response.ok) {
              for await (const item of host.open(res.response.value.body)) {
                collected.push(item);
                if (item.ok) invokeOpts.onEvent?.(item.value);
              }
            }
          },
        },
      );
      return { outcome, collected };
    };

    return { invoke, calls, egress, connectionKey };
  };

  it('chains L1 store:false turns with zero DB reads and resets when requestPropsHash changes', async () => {
    const store = createMemorySessionStore();
    let dbLookups = 0;
    const origLookup = store.lookupLongestPrefix.bind(store);
    store.lookupLongestPrefix = async (...args) => {
      dbLookups++;
      return await origLookup(...args);
    };

    let turn = 0;
    const harness = makeBranchHarness({
      retentionSeconds: 0,
      onWs: () => {
        turn++;
        return {
          kind: 'events',
          events: makeEvents({
            responseId: `resp_ws_${turn}`,
            store: false,
            output: [assistantText(`m_${turn}`, `Answer ${turn}`)],
          }),
        };
      },
      onHttp: () => { throw new Error('HTTP must not be called'); },
    });

    await harness.invoke({
      store: false,
      instructions: 'Be concise.',
      input: [{ type: 'message', role: 'user', content: 'Hi' }],
    }, store);
    expect(harness.calls).toHaveLength(1);
    expect(harness.calls[0]!.transport).toBe('ws');
    expect(harness.calls[0]!.payload.previous_response_id).toBeUndefined();
    expect(store.rows.size).toBe(0);
    expect(harness.egress.currentLocal()?.responseId).toBe('resp_ws_1');
    expect(harness.egress.currentLocal()?.durable).toBe(false);

    await harness.invoke({
      store: false,
      instructions: 'Be concise.',
      input: [
        { type: 'message', role: 'user', content: 'Hi' },
        { type: 'message', role: 'assistant', content: 'Answer 1' },
        { type: 'message', role: 'user', content: 'Next' },
      ],
    }, store);
    expect(dbLookups).toBe(0);
    expect(harness.calls[1]!.payload.previous_response_id).toBe('resp_ws_1');
    expect(harness.calls[1]!.payload.input).toEqual([{ type: 'message', role: 'user', content: 'Next' }]);

    await harness.invoke({
      store: false,
      instructions: 'Be verbose.',
      input: [
        { type: 'message', role: 'user', content: 'Hi' },
        { type: 'message', role: 'assistant', content: 'Answer 1' },
        { type: 'message', role: 'user', content: 'Next' },
        { type: 'message', role: 'assistant', content: 'Answer 2' },
        { type: 'message', role: 'user', content: 'Third' },
      ],
    }, store);
    expect(harness.calls[2]!.payload.previous_response_id).toBeUndefined();
    expect(harness.calls[2]!.payload.input).toHaveLength(5);
  });

  it('interop: HTTP store:true L2 seeds WS continuation, and websocket_connection_limit_reached reopens fresh WS using durable L2', async () => {
    const store = createMemorySessionStore();
    let seq = 0;
    let triggerConnectionLimit = false;

    const harness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: () => {
        if (triggerConnectionLimit) {
          triggerConnectionLimit = false;
          return {
            kind: 'error',
            error: protocolError(400, {
              error: {
                code: 'websocket_connection_limit_reached',
                message: '60 minute connection limit reached',
                type: 'invalid_request_error',
              },
            }).error,
          };
        }
        seq++;
        return {
          kind: 'events',
          events: makeEvents({ responseId: `resp_${seq}`, output: [assistantText(`m_${seq}`, `R${seq}`)] }),
        };
      },
      onHttp: () => {
        seq++;
        return {
          kind: 'events',
          events: makeEvents({ responseId: `resp_${seq}`, output: [assistantText(`m_${seq}`, `R${seq}`)] }),
        };
      },
    });

    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'U1' }] }, store, { withWsService: false });
    expect(harness.calls[0]!.transport).toBe('http');

    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'U1' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'U2' },
      ],
    }, store);
    expect(harness.calls[1]!.transport).toBe('ws');
    expect(harness.calls[1]!.payload.previous_response_id).toBe('resp_1');

    triggerConnectionLimit = true;
    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'U1' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'U2' },
        { type: 'message', role: 'assistant', content: 'R2' },
        { type: 'message', role: 'user', content: 'U3' },
      ],
    }, store);
    expect(harness.egress.discards).toHaveLength(1);
    expect(harness.calls[2]!.transport).toBe('ws');
    expect(harness.calls[2]!.payload.previous_response_id).toBe('resp_2');
    expect(harness.calls[3]!.transport).toBe('ws');
    expect(harness.calls[3]!.payload.previous_response_id).toBe('resp_2');
    expect(harness.calls[3]!.payload.input).toEqual([{ type: 'message', role: 'user', content: 'U3' }]);
  });

  it('retries stateless on healthy WS first for previous_response_not_found, and skips the invalidated id if falling back to HTTP', async () => {
    const store = createMemorySessionStore();
    let seq = 0;
    let wsMode: 'ok' | 'not_found_then_ok' | 'not_found_then_500' = 'ok';

    const harness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: payload => {
        if (wsMode === 'not_found_then_ok' && payload.previous_response_id !== undefined) {
          wsMode = 'ok';
          return {
            kind: 'error',
            error: protocolError(400, {
              error: {
                code: 'previous_response_not_found',
                param: 'previous_response_id',
                message: 'Previous response not found.',
              },
            }).error,
          };
        }
        if (wsMode === 'not_found_then_500') {
          if (payload.previous_response_id !== undefined) {
            return {
              kind: 'error',
              error: protocolError(400, {
                error: { code: 'previous_response_not_found', message: 'not found' },
              }).error,
            };
          }
          return {
            kind: 'error',
            error: protocolError(502, { error: { message: 'ws backend 502' } }).error,
          };
        }
        seq++;
        return {
          kind: 'events',
          events: makeEvents({ responseId: `resp_${seq}`, output: [assistantText(`m_${seq}`, `R${seq}`)] }),
        };
      },
      onHttp: () => {
        seq++;
        return {
          kind: 'events',
          events: makeEvents({ responseId: `resp_http_${seq}`, output: [assistantText(`m_${seq}`, `HTTP_${seq}`)] }),
        };
      },
    });

    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'A' }] }, store);

    wsMode = 'not_found_then_ok';
    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'A' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'B' },
      ],
    }, store);
    expect(harness.calls.map(c => [c.transport, c.payload.previous_response_id ?? null])).toEqual([
      ['ws', null],
      ['ws', 'resp_1'],
      ['ws', null],
    ]);
    expect(harness.egress.discards).toHaveLength(0);

    wsMode = 'not_found_then_500';
    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'A' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'B' },
        { type: 'message', role: 'assistant', content: 'R2' },
        { type: 'message', role: 'user', content: 'C' },
      ],
    }, store);
    expect(harness.calls.slice(3).map(c => [c.transport, c.payload.previous_response_id ?? null])).toEqual([
      ['ws', 'resp_2'],
      ['ws', null],
      ['http', null],
    ]);
    expect(harness.egress.discards).toHaveLength(1);
  });

  it('returns 429 immediately on WS or Stateful HTTP without retrying stateless on the same upstream', async () => {
    const store = createMemorySessionStore();
    let mode: 'seed' | 'ws_429' | 'ws_500_http_429' | 'ws_client_400' = 'seed';

    const harness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: () => {
        if (mode === 'ws_429') {
          return { kind: 'error', error: protocolError(429, { error: { message: 'ws rate limited' } }).error };
        }
        if (mode === 'ws_500_http_429') {
          return { kind: 'error', error: protocolError(500, { error: { message: 'ws 500' } }).error };
        }
        if (mode === 'ws_client_400') {
          return { kind: 'error', error: protocolError(400, { error: { code: 'context_length_exceeded', message: 'too long' } }).error };
        }
        return {
          kind: 'events',
          events: makeEvents({ responseId: 'resp_seed', output: [assistantText('m1', 'Seed')] }),
        };
      },
      onHttp: () => ({
        kind: 'error',
        error: protocolError(429, { error: { message: 'http stateful rate limited' } }).error,
      }),
    });

    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'Seed' }] }, store);
    const turn2Input: CanonicalOpenAIResponsesPayload = {
      input: [
        { type: 'message', role: 'user', content: 'Seed' },
        { type: 'message', role: 'assistant', content: 'Seed' },
        { type: 'message', role: 'user', content: 'Follow' },
      ],
    };

    mode = 'ws_429';
    const r429 = await harness.invoke(turn2Input, store);
    expect(r429.outcome.ok).toBe(false);
    if (!r429.outcome.ok && r429.outcome.error.kind === 'protocol') {
      expect(r429.outcome.error.head.status).toBe(429);
    }
    expect(harness.calls).toHaveLength(2);
    expect(harness.calls[1]!.transport).toBe('ws');
    expect(harness.egress.currentLocal()).toBeNull();

    mode = 'ws_500_http_429';
    const rHttp429 = await harness.invoke(turn2Input, store);
    expect(rHttp429.outcome.ok).toBe(false);
    if (!rHttp429.outcome.ok && rHttp429.outcome.error.kind === 'protocol') {
      expect(rHttp429.outcome.error.head.status).toBe(429);
    }
    expect(harness.calls.slice(2).map(c => [c.transport, c.payload.previous_response_id ?? null])).toEqual([
      ['ws', 'resp_seed'],
      ['http', 'resp_seed'],
    ]);

    mode = 'ws_client_400';
    const r400 = await harness.invoke(turn2Input, store);
    expect(r400.outcome.ok).toBe(false);
    expect(harness.calls).toHaveLength(5);
    expect(harness.calls[4]!.transport).toBe('ws');
  });

  it('falls back through Stateful HTTP -> Stateless HTTP on WS 5xx/handshake rejection/oversized payload, applies cooldown only on handshake rejection, and retries fresh WS on stale socket', async () => {
    const store = createMemorySessionStore();
    let seq = 0;
    let wsFault: 'none' | 'stale_once' | 'too_large' | 'handshake_404' | 'ws_503' = 'none';
    let http5xxOnStateful = false;

    const harness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: () => {
        if (wsFault === 'stale_once') {
          wsFault = 'none';
          return { kind: 'error', error: { kind: 'transport', error: new WebSocketStaleConnectionError('idle eof') } };
        }
        if (wsFault === 'too_large') {
          return {
            kind: 'error',
            error: {
              kind: 'transport',
              error: new WebSocketMessageTooLargeError(1024, 512),
            },
          };
        }
        if (wsFault === 'handshake_404') {
          return {
            kind: 'error',
            error: {
              kind: 'transport',
              error: new WebSocketUpgradeRejectedError({ status: 404, statusText: 'Not Found', headers: [], body: new Uint8Array() }),
            },
          };
        }
        if (wsFault === 'ws_503') {
          return { kind: 'error', error: protocolError(503, { error: { message: 'ws overloaded' } }).error };
        }
        seq++;
        return { kind: 'events', events: makeEvents({ responseId: `resp_${seq}`, output: [assistantText(`m_${seq}`, `R${seq}`)] }) };
      },
      onHttp: payload => {
        if (http5xxOnStateful && payload.previous_response_id !== undefined) {
          return { kind: 'error', error: protocolError(502, { error: { message: 'stateful http 502' } }).error };
        }
        seq++;
        return { kind: 'events', events: makeEvents({ responseId: `resp_http_${seq}`, output: [assistantText(`m_${seq}`, `H${seq}`)] }) };
      },
    });

    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'S1' }] }, store);

    wsFault = 'stale_once';
    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'S1' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'S2' },
      ],
    }, store);
    expect(harness.calls.slice(1).map(c => c.transport)).toEqual(['ws', 'ws']);

    wsFault = 'too_large';
    const discardsBeforeTooLarge = harness.egress.discards.length;
    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'S1' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'S2' },
        { type: 'message', role: 'assistant', content: 'R2' },
        { type: 'message', role: 'user', content: 'Big' },
      ],
    }, store);
    expect(harness.calls.slice(3).map(c => [c.transport, c.payload.previous_response_id ?? null])).toEqual([
      ['ws', 'resp_2'],
      ['http', 'resp_2'],
    ]);
    expect(harness.egress.discards).toHaveLength(discardsBeforeTooLarge);
    expect(harness.egress.service.isHttpFallbackCoolingDown(harness.connectionKey)).toBe(false);

    wsFault = 'ws_503';
    http5xxOnStateful = true;
    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'S1' },
        { type: 'message', role: 'assistant', content: 'R1' },
        { type: 'message', role: 'user', content: 'S2' },
        { type: 'message', role: 'assistant', content: 'R2' },
        { type: 'message', role: 'user', content: 'Big' },
        { type: 'message', role: 'assistant', content: 'H3' },
        { type: 'message', role: 'user', content: 'Fallback4' },
      ],
    }, store);
    expect(harness.calls.slice(5).map(c => [c.transport, c.payload.previous_response_id ?? null])).toEqual([
      ['ws', 'resp_http_3'],
      ['http', 'resp_http_3'],
      ['http', null],
    ]);

    wsFault = 'handshake_404';
    http5xxOnStateful = false;
    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'HS1' }] }, store);
    expect(harness.egress.service.isHttpFallbackCoolingDown(harness.connectionKey)).toBe(true);
    const countBeforeCooldownTurn = harness.calls.length;
    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'HS2' }] }, store);
    expect(harness.calls.slice(countBeforeCooldownTurn).map(c => c.transport)).toEqual(['http']);
  });

  it('tracks interrupted response.incomplete turns in WS L1 for post-interrupt steer continuation and clears stale L1 on other non-completed terminals', async () => {
    const store = createMemorySessionStore(TEST_HASHER_A);
    let turn = 0;
    const completedReasoning: OpenAIResponsesOutputItemEx = {
      type: 'reasoning',
      id: 'rs_int_1',
      summary: [{ type: 'summary_text', text: 'partial thought' }],
      encrypted_content: 'enc_reasoning_blob',
    };

    const harness = makeBranchHarness({
      retentionSeconds: 0,
      onWs: () => {
        turn++;
        if (turn === 1) {
          return {
            kind: 'events',
            events: [
              {
                type: 'response.incomplete',
                response: {
                  id: 'resp_int_empty',
                  object: 'response',
                  model: 'gpt-5',
                  status: 'incomplete',
                  output: [],
                  error: null,
                  incomplete_details: { reason: 'interrupted' },
                },
              },
            ],
          };
        }
        if (turn === 2) {
          return {
            kind: 'events',
            events: [
              {
                type: 'response.incomplete',
                response: {
                  id: 'resp_int_reasoning',
                  object: 'response',
                  model: 'gpt-5',
                  status: 'incomplete',
                  output: [completedReasoning],
                  error: null,
                  incomplete_details: { reason: 'interrupted' },
                },
              },
            ],
          };
        }
        if (turn === 3) {
          return {
            kind: 'events',
            events: [
              {
                type: 'response.incomplete',
                response: {
                  id: 'resp_max_tokens',
                  object: 'response',
                  model: 'gpt-5',
                  status: 'incomplete',
                  output: [],
                  error: null,
                  incomplete_details: { reason: 'max_output_tokens' },
                },
              },
            ],
          };
        }
        return {
          kind: 'events',
          events: makeEvents({ responseId: `resp_done_${turn}`, output: [assistantText(`m_${turn}`, 'Done')] }),
        };
      },
      onHttp: () => { throw new Error('unexpected HTTP fallback'); },
    });

    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'First prompt' }] }, store);
    expect(harness.egress.currentLocal()?.responseId).toBe('resp_int_empty');

    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'First prompt' },
        { type: 'message', role: 'user', content: 'Steer 1' },
      ],
    }, store);
    expect(harness.calls[1]!.payload.previous_response_id).toBe('resp_int_empty');
    expect(harness.calls[1]!.payload.input).toEqual([{ type: 'message', role: 'user', content: 'Steer 1' }]);
    expect(harness.egress.currentLocal()?.responseId).toBe('resp_int_reasoning');

    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'First prompt' },
        { type: 'message', role: 'user', content: 'Steer 1' },
        completedReasoning,
        { type: 'message', role: 'user', content: 'Steer 2' },
      ],
    }, store);
    expect(harness.calls[2]!.payload.previous_response_id).toBe('resp_int_reasoning');
    expect(harness.calls[2]!.payload.input).toEqual([{ type: 'message', role: 'user', content: 'Steer 2' }]);
    expect(harness.egress.currentLocal()).toBeNull();

    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'First prompt' },
        { type: 'message', role: 'user', content: 'Steer 1' },
        completedReasoning,
        { type: 'message', role: 'user', content: 'Steer 2' },
        { type: 'message', role: 'user', content: 'Fresh retry' },
      ],
    }, store);
    expect(harness.calls[3]!.payload.previous_response_id).toBeUndefined();
    expect(harness.calls[3]!.payload.input).toHaveLength(5);
  });

  it('suppresses L1 writes when WS rejects previous_response_id as unsupported', async () => {
    const store = createMemorySessionStore();
    let turn = 0;
    const harness = makeBranchHarness({
      retentionSeconds: 0,
      onWs: payload => {
        if (payload.previous_response_id !== undefined) {
          return {
            kind: 'error',
            error: protocolError(400, {
              error: {
                code: 'unsupported_parameter',
                param: 'previous_response_id',
                message: "Unsupported parameter: 'previous_response_id'",
              },
            }).error,
          };
        }
        turn++;
        return {
          kind: 'events',
          events: makeEvents({ responseId: `resp_u_${turn}`, output: [assistantText(`m_${turn}`, `U${turn}`)] }),
        };
      },
      onHttp: () => { throw new Error('HTTP must not be called'); },
    });

    await harness.invoke({ input: [{ type: 'message', role: 'user', content: 'A' }] }, store);
    expect(harness.egress.currentLocal()?.responseId).toBe('resp_u_1');

    await harness.invoke({
      input: [
        { type: 'message', role: 'user', content: 'A' },
        { type: 'message', role: 'assistant', content: 'U1' },
        { type: 'message', role: 'user', content: 'B' },
      ],
    }, store);
    expect(harness.egress.currentLocal()).toBeNull();
    expect(harness.calls.map(c => c.payload.previous_response_id ?? null)).toEqual([
      null,
      'resp_u_1',
      null,
    ]);
  });

  it('skips WS fallback retries once signal aborts on disarm and skips L1/L2 session mutations once foregroundAborted is true', async () => {
    const store = createMemorySessionStore();
    const retryClient = new AbortController();
    const retryRetention = createAttemptRetentionController({
      scopeSignal: retryClient.signal,
      clientSignal: retryClient.signal,
      drainTimeoutMs: 10_000,
    });
    retryRetention.control.arm();
    const retryHarness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: () => {
        retryClient.abort(new Error('client left during ws attempt'));
        retryRetention.control.disarm();
        return {
          kind: 'error',
          error: protocolError(503, { error: { message: 'upstream unavailable' } }).error,
        };
      },
      onHttp: () => { throw new Error('HTTP fallback must not start after disarm abort'); },
    });

    const retryResult = await retryHarness.invoke(
      { input: [{ type: 'message', role: 'user', content: 'A' }] },
      store,
      { signal: retryRetention.signal, attemptRetention: retryRetention.control },
    );
    retryRetention.dispose();
    expect(retryResult.outcome.ok).toBe(false);
    expect(retryHarness.calls).toHaveLength(1);
    expect(retryHarness.egress.discards).toEqual([]);

    const midStreamClient = new AbortController();
    const midStreamRetention = createAttemptRetentionController({
      scopeSignal: midStreamClient.signal,
      clientSignal: midStreamClient.signal,
      drainTimeoutMs: 10_000,
    });
    midStreamRetention.control.arm();
    const drainHarness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: () => ({
        kind: 'events',
        events: makeEvents({ responseId: 'resp_drained', output: [assistantText('m_d', 'Drained tail')] }),
      }),
      onHttp: () => { throw new Error('HTTP must not be called'); },
    });
    const drainResult = await drainHarness.invoke(
      { input: [{ type: 'message', role: 'user', content: 'B' }] },
      store,
      {
        signal: midStreamRetention.signal,
        attemptRetention: midStreamRetention.control,
        onEvent: event => {
          if (event.type === 'response.created') {
            midStreamClient.abort(new Error('client left mid-stream'));
          }
        },
      },
    );
    midStreamRetention.dispose();
    expect(drainResult.outcome.ok).toBe(true);
    expect(drainHarness.egress.currentLocal()).toBeNull();
    expect(store.rows.size).toBe(0);

    const postCancelAbort = new AbortController();
    const postCancelHarness = makeBranchHarness({
      retentionSeconds: 3600,
      onWs: () => ({
        kind: 'error',
        error: protocolError(503, { error: { message: 'upstream unavailable' } }).error,
      }),
      onHttp: () => { throw new Error('HTTP fallback must not start after post-cancel abort'); },
    });
    const origDiscard = postCancelHarness.egress.service.discardActive.bind(postCancelHarness.egress.service);
    vi.spyOn(postCancelHarness.egress.service, 'discardActive').mockImplementation(async (key, reason) => {
      await origDiscard(key, reason);
      postCancelAbort.abort(new Error('aborted during discard'));
    });
    const postCancelResult = await postCancelHarness.invoke(
      { input: [{ type: 'message', role: 'user', content: 'C' }] },
      store,
      { signal: postCancelAbort.signal },
    );
    expect(postCancelResult.outcome.ok).toBe(false);
    if (!postCancelResult.outcome.ok) {
      expect(postCancelResult.outcome.error.kind).toBe('aborted');
    }
    expect(postCancelHarness.calls).toHaveLength(1);
  });
});
