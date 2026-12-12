import { describe, expect, it } from 'vitest';

import {
  operationOk,
  protocolError,
  rawError,
  type OperationStreamError,
  type ProtocolOperationError,
  type ProtocolOperationResult,
} from '../../../src/index.ts';
import {
  advanceUpstreamResponsesPrefixHashMany,
  classifyOpenAIResponsesPreviousResponseMismatch,
  computeUpstreamResponsesPrefixSeed,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
} from '../../../src/pipeline/lib/openai-responses-session.ts';
import { protocolOpSpaces, upstreamSpace } from '../../../src/pipeline/space.ts';
import { createManageOpenAIResponsesSessionStage } from '../../../src/pipeline/stages/manage-openai-responses-session.ts';
import type {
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
  headersToPlainEntries,
  ok,
  optional,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import {
  toOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

const hashItem = (seed: string, item: CanonicalOpenAIResponsesInputItem): string =>
  advanceUpstreamResponsesPrefixHashMany(seed, [item]);

const createMemorySessionStore = (): UpstreamResponsesSessionStore & {
  readonly rows: Map<string, UpstreamResponsesSessionRecord>;
} => {
  const rows = new Map<string, UpstreamResponsesSessionRecord>();
  const key = (upstreamId: string, prefixHash: string) => `${upstreamId}\u0000${prefixHash}`;
  return {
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
  it('normalizes strictly equivalent item encodings identically while preserving 1:1 semantic distinctions', () => {
    const seed = computeUpstreamResponsesPrefixSeed('gpt-5', []);

    const userStr: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: 'hello' };
    const userBlock: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'hello' }],
    };
    expect(hashItem(seed, userStr)).toBe(hashItem(seed, userBlock));

    const assistantOutput = toOpenAIResponsesInputItem({
      type: 'message',
      id: 'msg_server_1',
      role: 'assistant',
      status: 'completed',
      phase: null,
      content: [{ type: 'output_text', text: 'world', annotations: [], logprobs: [] }],
    })!;
    const assistantOutputNullAnnotations = toOpenAIResponsesInputItem({
      type: 'message',
      id: 'msg_server_2',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'world', annotations: null as unknown as [] }],
    })!;
    const assistantReplayStr: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'assistant',
      content: 'world',
    };
    const assistantInputText: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'assistant',
      content: [{ type: 'input_text', text: 'world' }],
    };
    expect(hashItem(seed, assistantOutput)).toBe(hashItem(seed, assistantReplayStr));
    expect(hashItem(seed, assistantOutput)).toBe(hashItem(seed, assistantOutputNullAnnotations));
    expect(hashItem(seed, assistantOutput)).toBe(hashItem(seed, assistantInputText));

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
    expect(hashItem(seed, imgAuto)).toBe(hashItem(seed, imgOmitted));
    expect(hashItem(seed, imgAuto)).not.toBe(hashItem(seed, imgHigh));

    const fnServer: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      id: 'fc_1',
      status: 'completed',
      call_id: 'call_1',
      name: 'lookup',
      arguments: '{"q":"a"}',
      caller: null,
    } as CanonicalOpenAIResponsesInputItem;
    const fnReplayNullNs: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      call_id: 'call_1',
      name: 'lookup',
      arguments: '{"q":"a"}',
      namespace: null,
    };
    const fnDifferentNs: CanonicalOpenAIResponsesInputItem = {
      type: 'function_call',
      call_id: 'call_1',
      name: 'lookup',
      arguments: '{"q":"a"}',
      namespace: 'tools',
    };
    expect(hashItem(seed, fnServer)).toBe(hashItem(seed, fnReplayNullNs));
    expect(hashItem(seed, fnServer)).not.toBe(hashItem(seed, fnDifferentNs));

    const reasoningA: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      id: 'rs_1',
      status: 'completed',
      summary: [],
      encrypted_content: 'enc_aaa',
    };
    const reasoningB: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      summary: [],
      encrypted_content: 'enc_bbb',
    };
    expect(hashItem(seed, reasoningA)).not.toBe(hashItem(seed, reasoningB));

    const reasoningNullFields = {
      type: 'reasoning',
      id: 'rs_null',
      status: 'completed',
      summary: null,
      encrypted_content: null,
    } as unknown as CanonicalOpenAIResponsesInputItem;
    const reasoningEmptyReplay: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      summary: [],
    };
    expect(hashItem(seed, reasoningNullFields)).toBe(hashItem(seed, reasoningEmptyReplay));

    const webSearchOutput = {
      type: 'web_search_call',
      id: 'ws_1',
      status: 'completed',
      action: { type: 'search', query: 'floway' },
      results: [{ title: 'Floway', url: 'https://example.test' }],
    } as unknown as CanonicalOpenAIResponsesInputItem;
    const webSearchReplay = {
      type: 'web_search_call',
      id: 'ws_1',
      status: 'completed',
      action: { type: 'search', query: 'floway' },
    } as unknown as CanonicalOpenAIResponsesInputItem;
    expect(hashItem(seed, webSearchOutput)).toBe(hashItem(seed, webSearchReplay));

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

    expect(computeUpstreamResponsesPrefixSeed('gpt-5', [])).not.toBe(
      computeUpstreamResponsesPrefixSeed('gpt-4.1', []),
    );
    expect(computeUpstreamResponsesPrefixSeed('gpt-5', [['x-tenant-id', 'tenant-1']])).not.toBe(
      computeUpstreamResponsesPrefixSeed('gpt-5', [['x-tenant-id', 'tenant-2']]),
    );
  });

  it('caps prefix scan to the last 4 assistant/compaction boundaries ordered longest to shortest', () => {
    const items: CanonicalOpenAIResponsesInputItem[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      items.push({ type: 'message', role: 'user', content: `u${turn}` });
      items.push({ type: 'message', role: 'assistant', content: `a${turn}` });
    }
    items.push({ type: 'message', role: 'user', content: 'u7' });

    const seed = computeUpstreamResponsesPrefixSeed('gpt-5', []);
    const scan = scanOpenAIResponsesPrefixCandidates(seed, items);
    expect(scan.candidatesDesc.map(c => c.splitIndex)).toEqual([12, 10, 8, 6]);
    expect(scan.hashedThroughIndex).toBe(12);
    expect(scan.hashAtHashedThrough).toBe(advanceUpstreamResponsesPrefixHashMany(seed, items.slice(0, 12)));
    expect(scan.candidatesDesc[0]!.prefixHash).toBe(scan.hashAtHashedThrough);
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
  type Handler = (payload: CanonicalOpenAIResponsesPayload) =>
    | { readonly kind: 'events'; readonly events: readonly OpenAIResponsesStreamEventEx[] }
    | { readonly kind: 'error'; readonly error: ProtocolOperationError<'openaiResponses'> };

  const makeHarness = (options: {
    readonly retentionSeconds?: number;
    readonly resolveScopeHeaders?: (input: { readonly headers: HttpHeaders }) => readonly (readonly [string, string])[];
    readonly handler: Handler;
  }) => {
    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    const terminal = defineTerminal({
      name: 'test:upstream:terminal',
      request: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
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
        'outbound.http.headers': optional,
      },
      response: {
        response: required,
      },
      stages: [
        createManageOpenAIResponsesSessionStage({
          name: 'test:openai-responses:manage-session',
          resolveRetentionSeconds: () => options.retentionSeconds ?? 3600,
          ...(options.resolveScopeHeaders !== undefined ? { resolveScopeHeaders: options.resolveScopeHeaders } : {}),
        }),
        terminal,
      ],
    });

    const upstream = stubUpstreamSnapshot({ id: 'up_1', version: 1 });
    const model = stubUpstreamModel({ upstreamModelId: 'gpt-test-wire' });

    const invoke = async (
      payload: CanonicalOpenAIResponsesPayload,
      store: UpstreamResponsesSessionStore | undefined,
      outboundHeaders?: HttpHeaders,
    ): Promise<readonly Result<OpenAIResponsesStreamEventEx, OperationStreamError>[]> => {
      const collected: Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] = [];
      await runPipeline(
        pipeline,
        {
          upstream,
          model,
          payload,
          ...(outboundHeaders !== undefined ? { 'outbound.http.headers': outboundHeaders } : {}),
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

  it('chains turns, decouples store:false read from write, scrubs injected previous_response_id, and passes through when disabled', async () => {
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

    const t2Events = await invoke({
      store: false,
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'Second' },
      ],
    }, store);
    expect(seenPayloads[1]!.previous_response_id).toBe('resp_1');
    expect(seenPayloads[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'Second' }]);
    const t2Completed = t2Events.find(item => item.ok && item.value.type === 'response.completed');
    expect(t2Completed?.ok && t2Completed.value.type === 'response.completed'
      ? Object.hasOwn(t2Completed.value.response, 'previous_response_id')
      : true).toBe(false);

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

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Hello' },
        { type: 'message', role: 'assistant', content: 'Reply 1' },
        { type: 'message', role: 'user', content: 'No store passed' },
      ],
    }, undefined);
    expect(seenPayloads[4]!.previous_response_id).toBeUndefined();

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

  it('enforces write guards, compaction root rules, scope-header isolation, and mismatch cascade/suppression', async () => {
    const store = createMemorySessionStore();
    let mode: 'normal' | 'echo_store_false' | 'not_found' | 'unsupported' | 'retained_compaction' | 'assistant_before_compaction' = 'normal';
    let callNum = 0;

    const { invoke, seenPayloads, upstream, model } = makeHarness({
      resolveScopeHeaders: ({ headers }) => headersToPlainEntries(headers),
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
        return {
          kind: 'events',
          events: makeEvents({
            responseId: `resp_${callNum}`,
            output: [assistantText(`msg_${callNum}`, `R${callNum}`)],
            ...(mode === 'echo_store_false' ? { store: false } : {}),
          }),
        };
      },
    });

    await invoke({ truncation: 'auto', input: [{ type: 'message', role: 'user', content: 'T-auto' }] }, store);
    await invoke({ background: true, input: [{ type: 'message', role: 'user', content: 'T-bg' }] }, store);
    mode = 'echo_store_false';
    await invoke({ input: [{ type: 'message', role: 'user', content: 'T-nostore' }] }, store);
    mode = 'normal';
    await invoke({ conversation: 'conv_1', input: [{ type: 'message', role: 'user', content: 'T-conv' }] }, store);
    expect(store.rows.size).toBe(0);

    await invoke({ input: [{ type: 'message', role: 'user', content: 'Tenant prompt' }] }, store, [['x-tenant-id', 'tenant-a']]);
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Tenant prompt' },
        { type: 'message', role: 'assistant', content: `R${callNum}` },
        { type: 'message', role: 'user', content: 'Other tenant' },
      ],
    }, store, [['x-tenant-id', 'tenant-b']]);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    const tenantATurn1Reply = `R${callNum - 1}`;
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Tenant prompt' },
        { type: 'message', role: 'assistant', content: tenantATurn1Reply },
        { type: 'message', role: 'user', content: 'Turn 2' },
      ],
    }, store, [['x-tenant-id', 'tenant-a']]);
    const tenantATurn2Reply = `R${callNum}`;
    expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_${callNum - 2}`);

    mode = 'not_found';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Tenant prompt' },
        { type: 'message', role: 'assistant', content: tenantATurn1Reply },
        { type: 'message', role: 'user', content: 'Turn 2' },
        { type: 'message', role: 'assistant', content: tenantATurn2Reply },
        { type: 'message', role: 'user', content: 'Turn 3' },
      ],
    }, store, [['x-tenant-id', 'tenant-a']]);
    expect(seenPayloads.at(-2)!.previous_response_id).toBe(`resp_${callNum - 2}`);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();
    expect(seenPayloads.at(-1)!.input).toHaveLength(5);

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Tenant prompt' },
        { type: 'message', role: 'assistant', content: tenantATurn1Reply },
        { type: 'message', role: 'user', content: 'Branch after cascade' },
      ],
    }, store, [['x-tenant-id', 'tenant-a']]);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    const unsupTurn1 = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Unsup 1' }] }, store, [['x-tenant-id', 'tenant-u']]);
    mode = 'unsupported';
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Unsup 1' },
        { type: 'message', role: 'assistant', content: `R${unsupTurn1}` },
        { type: 'message', role: 'user', content: 'Unsup 2' },
      ],
    }, store, [['x-tenant-id', 'tenant-u']]);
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
    }, store, [['x-tenant-id', 'tenant-u']]);
    expect(seenPayloads).toHaveLength(countAfterUnsup2 + 1);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    mode = 'retained_compaction';
    const retainedTurn = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Trigger retained compaction' }] }, store, [['x-tenant-id', 'tenant-c']]);
    mode = 'normal';
    await invoke({
      input: [
        { type: 'compaction', encrypted_content: 'cmp_blob_retained' },
        { type: 'message', role: 'assistant', content: 'After retained' },
        { type: 'message', role: 'user', content: 'Missing retained user' },
      ],
    }, store, [['x-tenant-id', 'tenant-c']]);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Retained user' },
        { type: 'compaction', encrypted_content: 'cmp_blob_retained' },
        { type: 'message', role: 'assistant', content: 'After retained' },
        { type: 'message', role: 'user', content: 'Follow up with retained user' },
      ],
    }, store, [['x-tenant-id', 'tenant-c']]);
    expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_rc_${retainedTurn}`);
    expect(seenPayloads.at(-1)!.input).toEqual([{ type: 'message', role: 'user', content: 'Follow up with retained user' }]);

    mode = 'assistant_before_compaction';
    const midTurn = callNum + 1;
    await invoke({ input: [{ type: 'message', role: 'user', content: 'Trigger mid-turn' }] }, store, [['x-tenant-id', 'tenant-e']]);
    mode = 'normal';
    await invoke({
      input: [
        { type: 'function_call', call_id: `call_${midTurn}`, name: 'lookup', arguments: '{}' },
        { type: 'compaction', encrypted_content: 'cmp_blob_mid_turn' },
        { type: 'message', role: 'assistant', content: 'After mid-turn' },
        { type: 'message', role: 'user', content: 'Must skip' },
      ],
    }, store, [['x-tenant-id', 'tenant-e']]);
    expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

    const triggerTurn = callNum + 1;
    await invoke({
      input: [
        { type: 'message', role: 'user', content: 'Before trigger' },
        { type: 'compaction_trigger' },
      ],
    }, store, [['x-tenant-id', 'tenant-d']]);
    const triggerSeed = computeUpstreamResponsesPrefixSeed(model.upstreamModelId, [['x-tenant-id', 'tenant-d']]);
    const unmatchableTriggerHash = advanceUpstreamResponsesPrefixHashMany(triggerSeed, [
      { type: 'message', role: 'user', content: 'Before trigger' },
      { type: 'compaction_trigger' },
      { type: 'message', role: 'assistant', content: `R${triggerTurn}` },
    ]);
    expect(await store.lookupLongestPrefix(upstream.id, [unmatchableTriggerHash], 0)).toBeNull();
  });
});
