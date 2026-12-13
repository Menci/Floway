import { describe, expect, it } from 'vitest';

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
  advanceUpstreamResponsesPrefixHashMany,
  advanceUpstreamResponsesPrefixStateMany,
  classifyOpenAIResponsesPreviousResponseMismatch,
  computeUpstreamResponsesPrefixSeed,
  createUpstreamResponsesPrefixState,
  deriveUpstreamResponsesPrefixHashKey,
  finalizeUpstreamResponsesPrefixHash,
  formatUpstreamResponsesPrefixHash,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
  UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN,
} from '../../../src/pipeline/lib/openai-responses-session.ts';
import { protocolOpSpaces, upstreamSpace } from '../../../src/pipeline/space.ts';
import { createManageOpenAIResponsesSessionStage } from '../../../src/pipeline/stages/manage-openai-responses-session.ts';
import type {
  OpenAIResponsesUpstreamLinkTarget,
  OpenAIResponsesUpstreamSessionMode,
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from '../../../src/responses-session.ts';
import {
  runPipeline,
  stubUpstreamModel,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '../helpers.ts';
import {
  compose,
  createStream,
  defineTerminal,
  err,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  createPolyHasher,
  hashUtf8String,
  type PolyHashDigest,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  createLazyText,
  encodeBase64,
  writeJsonStringContent,
  type ExternalBlobRef,
  type TextValue,
} from '@floway-dev/protocols/common';
import {
  toOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const TEST_SECRET_A = '11'.repeat(32);
const TEST_SECRET_B = '22'.repeat(32);
const TEST_KEY_A = deriveUpstreamResponsesPrefixHashKey(TEST_SECRET_A);
const TEST_KEY_B = deriveUpstreamResponsesPrefixHashKey(TEST_SECRET_B);

const hashItem = (
  key: PolyHashKey,
  seed: PolyHashDigest,
  item: CanonicalOpenAIResponsesInputItem,
): string => advanceUpstreamResponsesPrefixHashMany(key, seed, [item]);

const createMemorySessionStore = (
  prefixHashKey: PolyHashKey = TEST_KEY_A,
): UpstreamResponsesSessionStore & {
  readonly rows: Map<string, UpstreamResponsesSessionRecord>;
} => {
  const rows = new Map<string, UpstreamResponsesSessionRecord>();
  const key = (upstreamId: string, prefixHash: string) => `${upstreamId}\u0000${prefixHash}`;
  return {
    prefixHashKey,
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
    const key = TEST_KEY_A;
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
    expect(hashItem(key, seed, userStr)).toMatch(/^v2:[0-9a-f]{64}$/);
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
    const seedJson = JSON.stringify([UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN, 'scope-default', 'gpt-5']);
    const expectedMalformedHash = formatUpstreamResponsesPrefixHash(
      key,
      hashUtf8String(
        key,
        `${seedJson}\n${JSON.stringify({
          arguments: { raw: '{"unterminated":' },
          call_id: 'call_bad',
          name: 'lookup',
          type: 'function_call',
        })}\n`,
      ),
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
      .toBe(formatUpstreamResponsesPrefixHash(key, seed));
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

    // Streaming canonical JSON writer preserves key-order invariance across deeply
    // nested objects (including extra keys on merged assistant messages) and keeps
    // surrogate pairs intact across the 32 KiB escape chunk boundary.
    const surrogateBoundaryText = `${'a'.repeat(32_767)}\u{1F680}"tail"`;
    const expectedSurrogateHash = formatUpstreamResponsesPrefixHash(
      key,
      hashUtf8String(
        key,
        `${seedJson}\n${JSON.stringify({
          content: [{ text: surrogateBoundaryText, type: 'input_text' }],
          role: 'user',
          type: 'message',
        })}\n`,
      ),
    );
    expect(hashItem(key, seed, {
      type: 'message',
      role: 'user',
      content: surrogateBoundaryText,
    })).toBe(expectedSurrogateHash);
    const mergedExtraKeys = advanceUpstreamResponsesPrefixHashMany(key, seed, [
      { type: 'message', role: 'assistant', content: 'A', a_pre: 0, extra: { b: 2, a: 1 }, s_mid: 1, z_post: 2 } as unknown as CanonicalOpenAIResponsesInputItem,
      { type: 'message', role: 'assistant', content: 'B', z_post: 2, s_mid: 1, extra: { a: 1, b: 2 }, a_pre: 0 } as unknown as CanonicalOpenAIResponsesInputItem,
    ]);
    const expectedMergedExtraHash = formatUpstreamResponsesPrefixHash(
      key,
      hashUtf8String(
        key,
        `${seedJson}\n${JSON.stringify({
          a_pre: 0,
          content: [{ text: 'AB', type: 'output_text' }],
          extra: { a: 1, b: 2 },
          role: 'assistant',
          s_mid: 1,
          type: 'message',
          z_post: 2,
        })}\n`,
      ),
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

    // Distinct serverSecrets yield distinct keyed v2 prefix hashes for identical inputs.
    const seedB = computeUpstreamResponsesPrefixSeed(TEST_KEY_B, 'scope-default', 'gpt-5');
    expect(hashItem(TEST_KEY_A, seed, userStr)).not.toBe(hashItem(TEST_KEY_B, seedB, userStr));

    // Multi-record newline-delimited canonical JSON framing matches flat concatenated Poly130 hashing.
    const largeText = `${'prefix-leaf-'.repeat(40)}中文🚀`;
    const userItem: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: largeText };
    const assistantItem: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'assistant', content: 'ok' };
    const actualPrefixHash = advanceUpstreamResponsesPrefixHashMany(key, seed, [userItem, assistantItem]);
    const flatDigest = hashUtf8String(
      key,
      `${seedJson}\n{"content":[{"text":"${largeText}","type":"input_text"}],"role":"user","type":"message"}\n{"content":[{"text":"ok","type":"output_text"}],"role":"assistant","type":"message"}\n`,
    );
    expect(actualPrefixHash).toBe(formatUpstreamResponsesPrefixHash(key, flatDigest));
  });

  it('caps prefix scan to the last 4 non-reasoning boundaries and cuts after trailing reasoning', () => {
    const items: CanonicalOpenAIResponsesInputItem[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      items.push({ type: 'message', role: 'user', content: `u${turn}` });
      items.push({ type: 'message', role: 'assistant', content: `a${turn}` });
    }
    items.push({ type: 'message', role: 'user', content: 'u7' });

    const key = TEST_KEY_A;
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

describe('createManageOpenAIResponsesSessionStage', () => {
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

    const pipeline = compose({
      name: 'test:openai-responses:session',
      spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
      request: {
        upstream: required,
        model: required,
        payload: required,
        action: required,
        'openaiResponses.stateful.upstreamMode': optional,
      },
      response: {
        response: required,
        'openaiResponses.stateful.linkTarget': optional,
      },
      stages: [
        createManageOpenAIResponsesSessionStage({
          name: 'test:openai-responses:manage-session',
          resolveRetentionSeconds: () => options.retentionSeconds ?? 3600,
          resolveScopeKey: options.resolveScopeKey ?? (snapshot => String((snapshot.config as { scope?: string }).scope ?? 'scope-default')),
        }),
        terminal,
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
        readonly upstreamMode?: OpenAIResponsesUpstreamSessionMode;
        readonly onLinkTarget?: (target: OpenAIResponsesUpstreamLinkTarget | undefined) => void;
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
          ...(invokeOptions.upstreamMode !== undefined
            ? { 'openaiResponses.stateful.upstreamMode': invokeOptions.upstreamMode }
            : {}),
        },
        stubUpstreamServices(store !== undefined ? { responsesSession: store } : {}),
        {
          onResponse: async (res, host) => {
            invokeOptions.onLinkTarget?.(res['openaiResponses.stateful.linkTarget']);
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
    const triggerSeed = computeUpstreamResponsesPrefixSeed(store.prefixHashKey, 'scope-d', model.upstreamModelId);
    const unmatchableTriggerHash = advanceUpstreamResponsesPrefixHashMany(store.prefixHashKey, triggerSeed, [
      { type: 'message', role: 'user', content: 'Before trigger' },
      { type: 'compaction_trigger' },
      { type: 'message', role: 'assistant', content: `R${triggerTurn}` },
    ]);
    expect(await store.lookupLongestPrefix(upstream.id, [unmatchableTriggerHash], 0)).toBeNull();
  });

  it('produces exact same v2 prefix_hash for LazyText blobs (base64 data URLs, wrapped UTF-8, and assistant parts) as flat strings', () => {
    const key = TEST_KEY_A;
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
      sha256: 'aa'.repeat(32),
      jsonEscapedPolyHash: hashUtf8String(key, pngBase64),
    };

    const utf8Text = `Line 1 "quoted" \\ slash\nLine 2\t中文😀\r\n${'segment-'.repeat(5_000)}`;
    const utf8Hasher = createPolyHasher(key);
    writeJsonStringContent(utf8Text, chunk => {
      utf8Hasher.updateUtf8String(chunk);
    });
    const utf8Digest = utf8Hasher.digest();
    const utf8BytesLen = new TextEncoder().encode(utf8Text).byteLength;
    const utf8Blob: ExternalBlobRef = {
      fileKey: 'blobs/utf8-1.txt',
      encoding: 'utf8',
      rawByteLength: utf8BytesLen,
      textByteLength: utf8BytesLen,
      jsonEscapedByteLength: utf8Digest.byteLength,
      sha256: 'bb'.repeat(32),
      jsonEscapedPolyHash: utf8Digest,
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
    expect(lazyHash).toMatch(/^v2:[0-9a-f]{64}$/);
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

  it('direct upstream link skips prefix upsert, forwards previous_response_id, emits linkTarget, respects bypass, and returns pre-stream rejections without internal retry', async () => {
    let lookupCalls = 0;
    let upsertCalls = 0;
    const baseStore = createMemorySessionStore();
    const store: UpstreamResponsesSessionStore = {
      prefixHashKey: baseStore.prefixHashKey,
      lookupLongestPrefix: (...args) => {
        lookupCalls += 1;
        return baseStore.lookupLongestPrefix(...args);
      },
      upsert: async record => {
        upsertCalls += 1;
        await baseStore.upsert(record);
      },
      deleteAncestors: (upstreamId, prefixHash) => baseStore.deleteAncestors(upstreamId, prefixHash),
    };

    let responseKind: 'ok' | 'not_found' = 'ok';
    const { invoke, seenPayloads } = makeHarness({
      handler: () => {
        if (responseKind === 'not_found') {
          return {
            kind: 'error',
            error: {
              kind: 'protocol',
              head: { status: 400, headers: [] },
              error: {
                error: {
                  type: 'invalid_request_error',
                  code: 'previous_response_not_found',
                  param: 'previous_response_id',
                  message: "Previous response with id 'resp_up_1' not found.",
                },
              },
            },
          };
        }
        return {
          kind: 'events',
          events: makeEvents({
            responseId: 'resp_up_2',
            output: [assistantText('msg_2', 'Direct linked reply')],
          }),
        };
      },
    });

    let lastLinkTarget: OpenAIResponsesUpstreamLinkTarget | undefined;
    await invoke(
      { input: [{ type: 'message', role: 'user', content: 'Suffix only' }] },
      store,
      {
        upstreamMode: { kind: 'direct', previousResponseId: 'resp_up_1' },
        onLinkTarget: target => { lastLinkTarget = target; },
      },
    );
    expect(upsertCalls).toBe(0);
    expect(seenPayloads).toHaveLength(1);
    expect(seenPayloads[0]!.previous_response_id).toBe('resp_up_1');
    expect(seenPayloads[0]!.input).toEqual([{ type: 'message', role: 'user', content: 'Suffix only' }]);
    expect(lastLinkTarget).toMatchObject({
      upstreamId: 'up_1',
      upstreamSessionKey: expect.stringMatching(/^v1:[0-9a-f]{64}$/),
      upstreamModelId: 'gpt-test-wire',
      retentionSeconds: 3600,
    });

    lastLinkTarget = undefined;
    await invoke(
      { store: false, input: [{ type: 'message', role: 'user', content: 'No store' }] },
      store,
      {
        upstreamMode: { kind: 'direct', previousResponseId: 'resp_up_1' },
        onLinkTarget: target => { lastLinkTarget = target; },
      },
    );
    expect(lastLinkTarget).toBeUndefined();

    // Seed a normal prefix entry first so `{ kind: 'bypass' }` proves it skips
    // both prefix lookup and upsert even when an ancestor exists in the store.
    await invoke(
      { input: [{ type: 'message', role: 'user', content: 'Seed prefix' }] },
      store,
    );
    expect(upsertCalls).toBe(1);
    lookupCalls = 0;
    upsertCalls = 0;
    lastLinkTarget = undefined;

    await invoke(
      {
        input: [
          { type: 'message', role: 'user', content: 'Seed prefix' },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'Direct linked reply' }],
          },
          { type: 'message', role: 'user', content: 'Bypass fallback' },
        ],
      },
      store,
      {
        upstreamMode: { kind: 'bypass' },
        onLinkTarget: target => { lastLinkTarget = target; },
      },
    );
    expect(lastLinkTarget).toBeUndefined();
    expect(lookupCalls).toBe(0);
    expect(upsertCalls).toBe(0);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    responseKind = 'not_found';
    const beforeReject = seenPayloads.length;
    const events = await invoke(
      { input: [{ type: 'message', role: 'user', content: 'Expired link' }] },
      store,
      {
        upstreamMode: { kind: 'direct', previousResponseId: 'resp_up_1' },
        onLinkTarget: target => { lastLinkTarget = target; },
      },
    );
    expect(events).toEqual([]);
    expect(lastLinkTarget).toBeUndefined();
    expect(seenPayloads).toHaveLength(beforeReject + 1);
  });
});
