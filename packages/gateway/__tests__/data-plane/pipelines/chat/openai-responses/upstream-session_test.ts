import { describe, expect, it } from 'vitest';

import {
  invokeHttpEntry,
  makeSimpleResponseEvents,
  seedUpstreamModel,
  withStubResponses,
} from './fixtures.ts';
import { openaiChatCompletionsEntry } from '../../../../../src/data-plane/pipelines/chat/openai-chat-completions/index.ts';
import { openaiResponsesEntry } from '../../../../../src/data-plane/pipelines/chat/openai-responses/index.ts';
import {
  advanceUpstreamResponsesPrefixHash,
  advanceUpstreamResponsesPrefixHashMany,
  classifyStandardOpenAIResponsesPreviousResponseMismatch,
  computeUpstreamResponsesPrefixSeed,
  findOpenAIResponsesBoundaryIndices,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
} from '../../../../../src/data-plane/pipelines/chat/openai-responses/lib/upstream-session.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCustomUpstreamConfig,
} from '../../common/test-fixtures.ts';
import { ok } from '@floway-dev/pipeline';
import {
  toOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { jsonResponse, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { protocolError, rawError, transportError } from '@floway-dev/upstream';

const makeCustomEvents = (options: {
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
  const events: OpenAIResponsesStreamEventEx[] = [
    { type: 'response.created', sequence_number: 0, response: base },
    { type: 'response.in_progress', sequence_number: 1, response: base },
  ];
  options.output.forEach((item, index) => {
    events.push({
      type: 'response.output_item.done',
      sequence_number: index + 2,
      output_index: index,
      item,
    });
  });
  events.push({
    type: 'response.completed',
    sequence_number: options.output.length + 2,
    response: {
      ...base,
      status: 'completed',
      output: [...options.output],
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
    },
  });
  return events;
};

describe('OpenAI Responses upstream-session hashing & mismatch helpers', () => {
  it('normalizes strictly equivalent item encodings identically while preserving 1:1 semantic distinctions', () => {
    const seed = computeUpstreamResponsesPrefixSeed('gpt-5', []);

    const userStr: CanonicalOpenAIResponsesInputItem = { type: 'message', role: 'user', content: 'hello' };
    const userBlock: CanonicalOpenAIResponsesInputItem = {
      type: 'message',
      role: 'user',
      content: [{ type: 'input_text', text: 'hello' }],
    };
    expect(advanceUpstreamResponsesPrefixHash(seed, userStr)).toBe(advanceUpstreamResponsesPrefixHash(seed, userBlock));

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
    expect(advanceUpstreamResponsesPrefixHash(seed, assistantOutput)).toBe(
      advanceUpstreamResponsesPrefixHash(seed, assistantReplayStr),
    );
    expect(advanceUpstreamResponsesPrefixHash(seed, assistantOutput)).toBe(
      advanceUpstreamResponsesPrefixHash(seed, assistantOutputNullAnnotations),
    );
    expect(advanceUpstreamResponsesPrefixHash(seed, assistantOutput)).toBe(
      advanceUpstreamResponsesPrefixHash(seed, assistantInputText),
    );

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
    expect(advanceUpstreamResponsesPrefixHash(seed, imgAuto)).toBe(advanceUpstreamResponsesPrefixHash(seed, imgOmitted));
    expect(advanceUpstreamResponsesPrefixHash(seed, imgAuto)).not.toBe(advanceUpstreamResponsesPrefixHash(seed, imgHigh));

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
    expect(advanceUpstreamResponsesPrefixHash(seed, fnServer)).toBe(advanceUpstreamResponsesPrefixHash(seed, fnReplayNullNs));
    expect(advanceUpstreamResponsesPrefixHash(seed, fnServer)).not.toBe(advanceUpstreamResponsesPrefixHash(seed, fnDifferentNs));

    const reasoningA: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      id: 'rs_1',
      status: 'completed',
      summary: [],
      encrypted_content: 'enc_aaa',
    };
    const reasoningAReplay: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      summary: [],
      encrypted_content: 'enc_aaa',
    };
    const reasoningB: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      summary: [],
      encrypted_content: 'enc_bbb',
    };
    expect(advanceUpstreamResponsesPrefixHash(seed, reasoningA)).toBe(advanceUpstreamResponsesPrefixHash(seed, reasoningAReplay));
    expect(advanceUpstreamResponsesPrefixHash(seed, reasoningA)).not.toBe(advanceUpstreamResponsesPrefixHash(seed, reasoningB));

    // Null encrypted_content/summary on reasoning and output-only web_search_call.results match omitted replay shapes.
    const reasoningNullFields = {
      type: 'reasoning',
      id: 'rs_null',
      summary: null,
      encrypted_content: null,
    } as unknown as CanonicalOpenAIResponsesInputItem;
    const reasoningEmptyReplay: CanonicalOpenAIResponsesInputItem = {
      type: 'reasoning',
      summary: [],
    };
    expect(advanceUpstreamResponsesPrefixHash(seed, reasoningNullFields)).toBe(
      advanceUpstreamResponsesPrefixHash(seed, reasoningEmptyReplay),
    );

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
    expect(advanceUpstreamResponsesPrefixHash(seed, webSearchOutput)).toBe(
      advanceUpstreamResponsesPrefixHash(seed, webSearchReplay),
    );

    // Non-replayable output items fail closed (`null`) rather than silently dropping items.
    expect(outputItemsToReplayableInputItems([
      {
        type: 'computer_call_output',
        id: 'cco_1',
        call_id: 'call_c1',
        output: { type: 'computer_screenshot' },
        status: 'failed',
      } as unknown as OpenAIResponsesOutputItemEx,
      {
        type: 'message',
        id: 'msg_1',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: 'done', annotations: [] }],
      },
    ])).toBeNull();

    // Seed isolates model id and upstream-declared scope headers.
    expect(computeUpstreamResponsesPrefixSeed('gpt-5', [])).not.toBe(
      computeUpstreamResponsesPrefixSeed('gpt-4.1', []),
    );
    expect(computeUpstreamResponsesPrefixSeed('gpt-5', [['x-tenant-id', 'tenant-1']])).not.toBe(
      computeUpstreamResponsesPrefixSeed('gpt-5', [['x-tenant-id', 'tenant-2']]),
    );
    expect(computeUpstreamResponsesPrefixSeed('gpt-5', [['openai-project', 'proj-1']])).not.toBe(
      computeUpstreamResponsesPrefixSeed('gpt-5', []),
    );
  });

  it('caps prefix scan to the last 4 assistant/compaction boundaries ordered longest to shortest', () => {
    const items: CanonicalOpenAIResponsesInputItem[] = [];
    for (let turn = 1; turn <= 6; turn++) {
      items.push({ type: 'message', role: 'user', content: `u${turn}` });
      items.push({ type: 'message', role: 'assistant', content: `a${turn}` });
    }
    items.push({ type: 'message', role: 'user', content: 'u7' });

    expect(findOpenAIResponsesBoundaryIndices(items)).toEqual([6, 8, 10, 12]);

    const seed = computeUpstreamResponsesPrefixSeed('gpt-5', []);
    const scan = scanOpenAIResponsesPrefixCandidates(seed, items);
    expect(scan.candidatesDesc.map(c => c.splitIndex)).toEqual([12, 10, 8, 6]);
    expect(scan.hashedThroughIndex).toBe(12);
    expect(scan.hashAtHashedThrough).toBe(advanceUpstreamResponsesPrefixHashMany(seed, items.slice(0, 12)));
    expect(scan.candidatesDesc[0]!.prefixHash).toBe(scan.hashAtHashedThrough);
  });

  it('classifies previous_response_id mismatch vs unsupported errors without false positives on unrelated errors', () => {
    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Previous response with id 'resp_1' not found.",
          type: 'invalid_request_error',
          param: 'previous_response_id',
          code: 'previous_response_not_found',
        },
      }).error,
    )).toBe('not_found');

    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Response with id 'resp_123' not found.",
          type: 'invalid_request_error',
          param: null,
          code: 'not_found',
        },
      }).error,
    )).toBe('not_found');

    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: 'Invalid previous_response_id',
          type: 'invalid_request_error',
          param: null,
        },
      }).error,
    )).toBe('not_found');

    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Previous response 'resp_123' cannot be used.",
          type: 'invalid_request_error',
          param: null,
        },
      }).error,
    )).toBe('not_found');

    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        error: {
          message: "Unsupported parameter: 'previous_response_id'",
          type: 'invalid_request_error',
          param: null,
          code: 'unsupported_parameter',
        },
      }).error,
    )).toBe('unsupported');

    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(400, {
        type: 'error' as const,
        message: "Previous response with id 'resp_abc' not found.",
      }).error,
    )).toBe('not_found');

    // Unrelated errors must not trigger mismatch fallback.
    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(404, { error: { message: 'Not Found', type: 'not_found_error' } }).error,
    )).toBe('none');
    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      protocolError(429, { error: { message: 'Rate limit exceeded', type: 'rate_limit_error', code: 'rate_limit_exceeded' } }).error,
    )).toBe('none');
    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      rawError({ status: 400, headers: [] }, { kind: 'text', text: 'bad' }).error,
    )).toBe('none');
    expect(classifyStandardOpenAIResponsesPreviousResponseMismatch(
      transportError(new Error('network reset')).error,
    )).toBe('none');
  });
});

describe('manageOpenAIResponsesUpstreamSessionStage integration', () => {
  const statefulConfig = (retentionSeconds = 3600) =>
    makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: retentionSeconds });

  it('chains Turn 1 -> Turn 2 -> Turn 3 via previous_response_id and decouples store:false read from write', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, { config: statefulConfig(3600) });

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(structuredClone(payload));
        const turn = seenPayloads.length;
        return {
          ...(payload.store === false ? {} : { storedRetentionSeconds: 3600 }),
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: `Reply ${turn}`,
              responseId: `resp_up_${turn}`,
              messageId: `msg_up_${turn}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      // Turn 1: store omitted (OpenAI default true) — wire payload must not mutate store.
      const t1 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: { model: 'gpt-test', stream: false, input: 'Hello' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      expect(seenPayloads[0]!.previous_response_id).toBeUndefined();
      expect(seenPayloads[0]!.store).toBeUndefined();

      // Turn 2 with store: false: STILL reads and matches Turn 1's response_id, but does NOT write resp_up_2.
      const t2 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          input: [
            { type: 'message', role: 'user', content: 'Hello' },
            { type: 'message', role: 'assistant', content: 'Reply 1' },
            { type: 'message', role: 'user', content: 'Second question' },
          ],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(seenPayloads[1]!.previous_response_id).toBe('resp_up_1');
      expect(seenPayloads[1]!.input).toEqual([
        { type: 'message', role: 'user', content: 'Second question' },
      ]);

      // Turn 3: resp_up_2 was not stored, so it falls back to Turn 1 (longest stored prefix) and sends Turn 2 + Turn 3 as delta.
      const t3 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Hello' },
            { type: 'message', role: 'assistant', content: 'Reply 1' },
            { type: 'message', role: 'user', content: 'Second question' },
            { type: 'message', role: 'assistant', content: 'Reply 2' },
            { type: 'message', role: 'user', content: 'Third question' },
          ],
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(seenPayloads[2]!.previous_response_id).toBe('resp_up_1');
      expect(seenPayloads[2]!.input).toEqual([
        { type: 'message', role: 'user', content: 'Second question' },
        { type: 'message', role: 'assistant', content: 'Reply 2' },
        { type: 'message', role: 'user', content: 'Third question' },
      ]);

      // Turn 4: now matches resp_up_3!
      const t4 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Hello' },
            { type: 'message', role: 'assistant', content: 'Reply 1' },
            { type: 'message', role: 'user', content: 'Second question' },
            { type: 'message', role: 'assistant', content: 'Reply 2' },
            { type: 'message', role: 'user', content: 'Third question' },
            { type: 'message', role: 'assistant', content: 'Reply 3' },
            { type: 'message', role: 'user', content: 'Fourth question' },
          ],
        },
      });
      expect(t4.response.status, t4.bodyText).toBe(200);
      expect(seenPayloads[3]!.previous_response_id).toBe('resp_up_3');
      expect(seenPayloads[3]!.input).toEqual([
        { type: 'message', role: 'user', content: 'Fourth question' },
      ]);
    });
  });

  it('on pre-stream mismatch, cascade-deletes ancestors, retries once with full payload, and keeps both attempts in dump', async () => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const envBase = createTestPipelineEnv({ auth: { apiKey } });
    await seedUpstreamModel(envBase.repo, { config: statefulConfig(3600) });

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    let failNextMismatch = false;

    const makeEnv = () => createTestPipelineEnv({ auth: { apiKey }, repo: envBase.repo });

    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(structuredClone(payload));
        if (failNextMismatch && payload.previous_response_id === 'resp_up_2') {
          failNextMismatch = false;
          return {
            response: {
              kind: 'error',
              error: protocolError(400, {
                error: {
                  message: "Previous response with id 'resp_up_2' not found.",
                  type: 'invalid_request_error',
                  param: 'previous_response_id',
                  code: 'previous_response_not_found',
                },
              }).error,
            },
          };
        }
        const idNum = seenPayloads.length;
        return {
          storedRetentionSeconds: 3600,
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: `Ans ${idNum}`,
              responseId: `resp_up_${idNum}`,
              messageId: `msg_${idNum}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      // Build chain resp_up_1 -> resp_up_2.
      await invokeHttpEntry(openaiResponsesEntry, makeEnv(), {
        body: { model: 'gpt-test', stream: false, input: 'Q1' },
      });
      await invokeHttpEntry(openaiResponsesEntry, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Q1' },
            { type: 'message', role: 'assistant', content: 'Ans 1' },
            { type: 'message', role: 'user', content: 'Q2' },
          ],
        },
      });
      expect(seenPayloads[1]!.previous_response_id).toBe('resp_up_1');

      // Turn 3 triggers mismatch on resp_up_2 -> deletes BOTH resp_up_2 and resp_up_1, retries full once!
      failNextMismatch = true;
      const t3 = await invokeHttpEntry(openaiResponsesEntry, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Q1' },
            { type: 'message', role: 'assistant', content: 'Ans 1' },
            { type: 'message', role: 'user', content: 'Q2' },
            { type: 'message', role: 'assistant', content: 'Ans 2' },
            { type: 'message', role: 'user', content: 'Q3' },
          ],
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      // Attempt 1 (delta with resp_up_2) + Attempt 2 (full stateless retry).
      expect(seenPayloads).toHaveLength(4);
      expect(seenPayloads[2]!.previous_response_id).toBe('resp_up_2');
      expect(seenPayloads[3]!.previous_response_id).toBeUndefined();
      expect(seenPayloads[3]!.input).toHaveLength(5);

      // Verify resp_up_1 (ancestor) was also deleted: a fresh follow-up branching off Q1/Ans 1 misses!
      const branchAfterCascade = await invokeHttpEntry(openaiResponsesEntry, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Q1' },
            { type: 'message', role: 'assistant', content: 'Ans 1' },
            { type: 'message', role: 'user', content: 'Q2-alt' },
          ],
        },
      });
      expect(branchAfterCascade.response.status).toBe(200);
      expect(seenPayloads[4]!.previous_response_id).toBeUndefined();
    });
  });

  it('skips persistence on truncation:auto, background:true, response.store:false, and isolates per API key', async () => {
    const keyA = makeTestApiKey({ id: 'key_a', key: 'sk-a' });
    const keyB = makeTestApiKey({ id: 'key_b', key: 'sk-b' });
    const envA = createTestPipelineEnv({ auth: { apiKey: keyA } });
    const envB = createTestPipelineEnv({ auth: { apiKey: keyB }, repo: envA.repo });
    await seedUpstreamModel(envA.repo, { config: statefulConfig(3600) });

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    let echoStoreFalse = false;
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(structuredClone(payload));
        const n = seenPayloads.length;
        return {
          storedRetentionSeconds: 3600,
          response: {
            kind: 'events',
            events: makeCustomEvents({
              responseId: `resp_${n}`,
              output: [{
                type: 'message',
                id: `msg_${n}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: `R${n}`, annotations: [] }],
              }],
              ...(echoStoreFalse ? { store: false } : {}),
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      // truncation: auto -> must not write
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: { model: 'gpt-test', stream: false, truncation: 'auto', input: 'T-auto' },
      });
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'T-auto' },
            { type: 'message', role: 'assistant', content: 'R1' },
            { type: 'message', role: 'user', content: 'follow' },
          ],
        },
      });
      expect(seenPayloads[1]!.previous_response_id).toBeUndefined();

      // background: true -> must not write
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: { model: 'gpt-test', stream: false, background: true, input: 'T-bg' },
      });
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'T-bg' },
            { type: 'message', role: 'assistant', content: 'R3' },
            { type: 'message', role: 'user', content: 'follow' },
          ],
        },
      });
      expect(seenPayloads[3]!.previous_response_id).toBeUndefined();

      // response.store === false echoed by upstream -> must not write
      echoStoreFalse = true;
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: { model: 'gpt-test', stream: false, input: 'T-server-nostore' },
      });
      echoStoreFalse = false;
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'T-server-nostore' },
            { type: 'message', role: 'assistant', content: 'R5' },
            { type: 'message', role: 'user', content: 'follow' },
          ],
        },
      });
      expect(seenPayloads[5]!.previous_response_id).toBeUndefined();

      // Key A writes a valid conversation; Key B sending the exact same history must NOT hit Key A's response_id.
      await invokeHttpEntry(openaiResponsesEntry, envA, {
        body: { model: 'gpt-test', stream: false, input: 'Shared prompt' },
      });
      await invokeHttpEntry(openaiResponsesEntry, envB, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Shared prompt' },
            { type: 'message', role: 'assistant', content: 'R7' },
            { type: 'message', role: 'user', content: 'Next' },
          ],
        },
      });
      expect(seenPayloads[7]!.previous_response_id).toBeUndefined();
    });
  });

  it('re-anchors chain root after inline compaction output and supports cross-protocol Chat Completions + ingress stateful chaining', async () => {
    const apiKey = makeTestApiKey({ openaiResponsesRetentionSeconds: 86400 });
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo, { config: statefulConfig(3600) });

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    let emitCompaction = true;
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(structuredClone(payload));
        const n = seenPayloads.length;
        if (emitCompaction) {
          emitCompaction = false;
          return {
            storedRetentionSeconds: 3600,
            response: {
              kind: 'events',
              events: makeCustomEvents({
                responseId: `resp_compact_${n}`,
                output: [
                  { type: 'compaction', id: 'cmp_up_1', encrypted_content: 'raw_cmp_blob' },
                  {
                    type: 'message',
                    id: 'msg_cmp_1',
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'Compacted reply', annotations: [] }],
                  },
                ],
              }).map(e => ok(e)),
            },
          };
        }
        return {
          storedRetentionSeconds: 3600,
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              text: `Turn reply ${n}`,
              responseId: `resp_up_${n}`,
              messageId: `msg_up_${n}`,
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      // Turn 1 emits inline compaction + assistant message.
      const t1 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Long history' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Body = JSON.parse(t1.bodyText) as { id: string; output: OpenAIResponsesOutputItemEx[] };
      expect(t1Body.output[0]!.type).toBe('compaction');

      // Turn 2 via ingress previous_response_id: gateway hydrates `[compaction, msg, user]` -> egress hits `resp_compact_1`!
      const t2 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Body.id,
          input: 'After compaction',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(seenPayloads[1]!.previous_response_id).toBe('resp_compact_1');
      expect(seenPayloads[1]!.input).toEqual([
        { type: 'message', role: 'user', content: 'After compaction' },
      ]);

      // Cross-protocol Chat Completions translated onto Responses target also gets stateful egress!
      const chat1 = await invokeHttpEntry(openaiChatCompletionsEntry, env, {
        path: '/v1/chat/completions',
        body: {
          model: 'gpt-test',
          stream: false,
          messages: [{ role: 'user', content: 'Chat turn 1' }],
        },
      });
      expect(chat1.response.status, chat1.bodyText).toBe(200);
      expect(seenPayloads[2]!.previous_response_id).toBeUndefined();

      const chat2 = await invokeHttpEntry(openaiChatCompletionsEntry, env, {
        path: '/v1/chat/completions',
        body: {
          model: 'gpt-test',
          stream: false,
          messages: [
            { role: 'user', content: 'Chat turn 1' },
            { role: 'assistant', content: 'Turn reply 3' },
            { role: 'user', content: 'Chat turn 2' },
          ],
        },
      });
      expect(chat2.response.status, chat2.bodyText).toBe(200);
      expect(seenPayloads[3]!.previous_response_id).toBe('resp_up_3');
      expect(seenPayloads[3]!.input).toEqual([
        { type: 'message', role: 'user', content: 'Chat turn 2' },
      ]);
    });
  });

  it('exercises real customPipelines.openaiResponses end-to-end and keeps both mismatch attempt and full retry in dump.exchanges', async () => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const envBase = createTestPipelineEnv({ auth: { apiKey } });
    await seedUpstreamModel(envBase.repo, { config: statefulConfig(3600) });

    const wireBodies: Record<string, unknown>[] = [];
    let callCount = 0;

    const sseFor = (responseId: string, text: string) => {
      const msg = {
        type: 'message',
        id: `msg_${callCount}`,
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text, annotations: [] }],
      };
      const completed = {
        type: 'response.completed',
        sequence_number: 1,
        response: {
          id: responseId,
          object: 'response',
          model: 'gpt-test-wire',
          status: 'completed',
          output: [msg],
          error: null,
          incomplete_details: null,
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      };
      return sseResponse(
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: 'response.output_item.done', sequence_number: 0, output_index: 0, item: msg })}\n\n`
        + `event: response.completed\ndata: ${JSON.stringify(completed)}\n\n`,
      );
    };

    await withMockedFetch(async request => {
      callCount++;
      const parsed = await request.json() as Record<string, unknown>;
      wireBodies.push(parsed);
      if (callCount === 1) {
        return sseFor('resp_wire_1', 'Wire reply 1');
      }
      if (callCount === 2) {
        // Reject previous_response_id on Attempt 1.
        return jsonResponse({
          error: {
            message: "Previous response with id 'resp_wire_1' not found.",
            type: 'invalid_request_error',
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          },
        }, 400);
      }
      return sseFor('resp_wire_2', 'Wire reply 2');
    }, async () => {
      // Turn 1 through real customPipelines.openaiResponses stores resp_wire_1.
      const t1 = await invokeHttpEntry(openaiResponsesEntry, createTestPipelineEnv({ auth: { apiKey }, repo: envBase.repo }), {
        body: { model: 'gpt-test', stream: false, input: 'Wire Q1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);

      // Turn 2 with dump enabled: Attempt 1 gets 400 mismatch, Attempt 2 retries full and succeeds with 200.
      const envTurn2 = createTestPipelineEnv({ auth: { apiKey }, repo: envBase.repo });
      const t2 = await invokeHttpEntry(
        openaiResponsesEntry,
        envTurn2,
        {
          body: {
            model: 'gpt-test',
            stream: false,
            input: [
              { type: 'message', role: 'user', content: 'Wire Q1' },
              { type: 'message', role: 'assistant', content: 'Wire reply 1' },
              { type: 'message', role: 'user', content: 'Wire Q2' },
            ],
          },
        },
      );
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(wireBodies).toHaveLength(3);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_wire_1');
      expect(wireBodies[2]!.previous_response_id).toBeUndefined();
      // Persisted dump must faithfully preserve BOTH HTTP exchanges (400 mismatch + 200 retry).
      expect(envTurn2.dumpStubs.stored).toHaveLength(1);
      const dumped = envTurn2.dumpStubs.stored[0]!.record;
      expect(dumped.meta.status).toBe(200);
      expect(dumped.meta.error).toBeNull();
      expect(dumped.capture?.exchanges).toHaveLength(2);
      expect(dumped.capture?.exchanges?.[0]?.response?.status).toBe(400);
      expect(dumped.capture?.exchanges?.[1]?.response?.status).toBe(200);
    });
  });

  it('scrubs injected upstream previous_response_id from client response resources on both stateless and ingress-stateful turns', async () => {
    const apiKey = makeTestApiKey({ openaiResponsesRetentionSeconds: 86400 });
    const env = createTestPipelineEnv({ auth: { apiKey } });
    await env.repo.apiKeys.save(apiKey);
    await seedUpstreamModel(env.repo, { config: statefulConfig(3600) });

    let turn = 0;
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        turn++;
        return {
          ...(payload.store === false ? {} : { storedRetentionSeconds: 3600 }),
          response: {
            kind: 'events',
            events: makeCustomEvents({
              responseId: `resp_up_${turn}`,
              ...(payload.previous_response_id ? { previousResponseId: payload.previous_response_id } : {}),
              output: [{
                type: 'message',
                id: `msg_up_${turn}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: `Ans ${turn}`, annotations: [] }],
              }],
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      // Stateless client: Turn 2 with store: false still injects resp_up_1 upstream,
      // yet client must observe previous_response_id: null (never resp_up_1).
      const s1 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: { model: 'gpt-test', stream: false, input: 'Stateless 1' },
      });
      expect(s1.response.status).toBe(200);
      const s2 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          input: [
            { type: 'message', role: 'user', content: 'Stateless 1' },
            { type: 'message', role: 'assistant', content: 'Ans 1' },
            { type: 'message', role: 'user', content: 'Stateless 2' },
          ],
        },
      });
      expect(s2.response.status).toBe(200);
      expect((JSON.parse(s2.bodyText) as { previous_response_id: string | null }).previous_response_id).toBeNull();

      // Ingress-stateful client: Turn 2 must preserve gateway ID (not upstream resp_up_3).
      const g1 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Stateful 1' },
      });
      const g1Id = (JSON.parse(g1.bodyText) as { id: string }).id;
      const g2 = await invokeHttpEntry(openaiResponsesEntry, env, {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: g1Id, input: 'Stateful 2' },
      });
      expect(g2.response.status).toBe(200);
      expect((JSON.parse(g2.bodyText) as { previous_response_id: string | null }).previous_response_id).toBe(g1Id);
    });
  });

  it('suppresses re-seeding after unsupported_parameter rejection, isolates passthrough tenant headers, and skips unsafe compaction/compaction_trigger writes', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      config: makeTestCustomUpstreamConfig({
        openaiResponsesRetentionSeconds: 3600,
        ingressHeadersRules: [{ key: 'x-tenant-id', value: null }],
      }),
    });

    const seenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    let mode: 'normal' | 'unsupported' | 'retained_compaction' | 'assistant_before_compaction' = 'normal';

    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenPayloads.push(structuredClone(payload));
        const n = seenPayloads.length;
        if (mode === 'unsupported' && payload.previous_response_id !== undefined) {
          return {
            response: {
              kind: 'error',
              error: protocolError(400, {
                error: {
                  message: "Unsupported parameter: 'previous_response_id'",
                  type: 'invalid_request_error',
                  param: null,
                  code: 'unsupported_parameter',
                },
              }).error,
            },
          };
        }
        if (mode === 'retained_compaction') {
          return {
            storedRetentionSeconds: 3600,
            response: {
              kind: 'events',
              events: makeCustomEvents({
                responseId: `resp_rc_${n}`,
                output: [
                  {
                    type: 'message',
                    id: `msg_u_${n}`,
                    role: 'user',
                    status: 'completed',
                    content: [{ type: 'input_text', text: 'Retained user' }],
                  } as unknown as OpenAIResponsesOutputItemEx,
                  { type: 'compaction', id: `cmp_${n}`, encrypted_content: 'cmp_blob_retained' },
                  {
                    type: 'message',
                    id: `msg_a_${n}`,
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'After retained', annotations: [] }],
                  },
                ],
              }).map(e => ok(e)),
            },
          };
        }
        if (mode === 'assistant_before_compaction') {
          return {
            storedRetentionSeconds: 3600,
            response: {
              kind: 'events',
              events: makeCustomEvents({
                responseId: `resp_abc_${n}`,
                output: [
                  {
                    type: 'function_call',
                    id: `fc_${n}`,
                    call_id: `call_${n}`,
                    name: 'lookup',
                    arguments: '{}',
                    status: 'completed',
                  },
                  { type: 'compaction', id: `cmp_abc_${n}`, encrypted_content: 'cmp_blob_mid_turn' },
                  {
                    type: 'message',
                    id: `msg_abc_${n}`,
                    role: 'assistant',
                    status: 'completed',
                    content: [{ type: 'output_text', text: 'After mid-turn', annotations: [] }],
                  },
                ],
              }).map(e => ok(e)),
            },
          };
        }
        return {
          storedRetentionSeconds: 3600,
          response: {
            kind: 'events',
            events: makeCustomEvents({
              responseId: `resp_${n}`,
              output: [{
                type: 'message',
                id: `msg_${n}`,
                role: 'assistant',
                status: 'completed',
                content: [{ type: 'output_text', text: `R${n}`, annotations: [] }],
              }],
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      // Tenant isolation via custom passthrough ingressHeadersRules.
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-a' },
        body: { model: 'gpt-test', stream: false, input: 'Tenant prompt' },
      });
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-b' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Tenant prompt' },
            { type: 'message', role: 'assistant', content: 'R1' },
            { type: 'message', role: 'user', content: 'Follow-up' },
          ],
        },
      });
      expect(seenPayloads[1]!.previous_response_id).toBeUndefined();

      // Unsupported previous_response_id suppresses writing on the stateless retry so Turn 3 avoids another 400 loop.
      mode = 'unsupported';
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-a' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Tenant prompt' },
            { type: 'message', role: 'assistant', content: 'R1' },
            { type: 'message', role: 'user', content: 'Turn 2 unsupported' },
          ],
        },
      });
      const countAfterTurn2 = seenPayloads.length;
      expect(seenPayloads[countAfterTurn2 - 2]!.previous_response_id).toBe('resp_1');
      expect(seenPayloads[countAfterTurn2 - 1]!.previous_response_id).toBeUndefined();

      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-a' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Tenant prompt' },
            { type: 'message', role: 'assistant', content: 'R1' },
            { type: 'message', role: 'user', content: 'Turn 2 unsupported' },
            { type: 'message', role: 'assistant', content: `R${countAfterTurn2}` },
            { type: 'message', role: 'user', content: 'Turn 3 direct stateless' },
          ],
        },
      });
      // Only 1 upstream call on Turn 3 (no repeated 400 round-trip).
      expect(seenPayloads).toHaveLength(countAfterTurn2 + 1);
      expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

      // Compaction preceded solely by retained user messages persists the full
      // `[retained_user, compaction, msg]` root: omitting `retained_user` must miss,
      // while replaying the full retained root hits `resp_rc_*`.
      mode = 'retained_compaction';
      const retainedTurn = seenPayloads.length + 1;
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-c' },
        body: { model: 'gpt-test', stream: false, input: 'Trigger retained compaction' },
      });
      mode = 'normal';
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-c' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'compaction', encrypted_content: 'cmp_blob_retained' },
            { type: 'message', role: 'assistant', content: 'After retained' },
            { type: 'message', role: 'user', content: 'Must not resurrect dropped user item' },
          ],
        },
      });
      expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-c' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Retained user' },
            { type: 'compaction', encrypted_content: 'cmp_blob_retained' },
            { type: 'message', role: 'assistant', content: 'After retained' },
            { type: 'message', role: 'user', content: 'Follow up with retained user' },
          ],
        },
      });
      expect(seenPayloads.at(-1)!.previous_response_id).toBe(`resp_rc_${retainedTurn}`);
      expect(seenPayloads.at(-1)!.input).toEqual([
        { type: 'message', role: 'user', content: 'Follow up with retained user' },
      ]);

      // Compaction preceded by a non-user assistant item (`function_call`) must skip persisting.
      mode = 'assistant_before_compaction';
      const midTurn = seenPayloads.length + 1;
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-e' },
        body: { model: 'gpt-test', stream: false, input: 'Trigger mid-turn compaction' },
      });
      mode = 'normal';
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-e' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'function_call', call_id: `call_${midTurn}`, name: 'lookup', arguments: '{}' },
            { type: 'compaction', encrypted_content: 'cmp_blob_mid_turn' },
            { type: 'message', role: 'assistant', content: 'After mid-turn' },
            { type: 'message', role: 'user', content: 'Must skip' },
          ],
        },
      });
      expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();

      // Ephemeral `compaction_trigger` in input with no compaction output must not store an unmatchable row.
      const beforeTrigger = seenPayloads.length;
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-d' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Before trigger' },
            { type: 'compaction_trigger' },
          ],
        },
      });
      await invokeHttpEntry(openaiResponsesEntry, env, {
        headers: { 'x-tenant-id': 'tenant-d' },
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Before trigger' },
            { type: 'message', role: 'assistant', content: `R${beforeTrigger + 1}` },
            { type: 'message', role: 'user', content: 'After trigger' },
          ],
        },
      });
      expect(seenPayloads.at(-1)!.previous_response_id).toBeUndefined();
    });
  });
});
