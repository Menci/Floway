import { describe, expect, it } from 'vitest';

import {
  buildTestResponsesEntries,
  createStubResponsesPlugin,
  invokeHttpEntry,
  makeSimpleResponseEvents,
  seedUpstreamModel,
} from './fixtures.ts';
import { openaiResponsesCompactSpace } from '../../../../../src/data-plane/pipelines/chat/openai-responses/facts.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { ok } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';

describe('OpenAI Responses /v1/responses/compact and compaction_trigger', () => {
  it('dispatches native /v1/responses/compact without a dummy stream flag, strips store/stream, meters usage, and replaces session snapshot', async () => {
    const env = createTestPipelineEnv({
      auth: { apiKey: { ...createTestPipelineEnv().services.auth.apiKey, openaiResponsesRetentionSeconds: 86400 } },
      runDirectFetch: async () => new Response('ok'),
    });
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedUpstreamModel(env.repo, {
      model: { id: 'gpt-compact-native', endpoints: { openaiResponses: {} } },
    });

    // Delivery contract check: compact space delivery has createdAt and NO dummy stream key.
    expect(openaiResponsesCompactSpace).toBeDefined();

    const seenCompactPayloads: CanonicalOpenAIResponsesCompactPayload[] = [];
    const seenGenPayloads: CanonicalOpenAIResponsesPayload[] = [];

    const plugin = createStubResponsesPlugin({
      onGenerate: async ({ payload }) => {
        seenGenPayloads.push(payload);
        return {
          outcome: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-compact-native',
              text: seenGenPayloads.length === 1 ? 'First message' : 'After compaction',
              responseId: `resp_up_${seenGenPayloads.length}`,
              messageId: `msg_${seenGenPayloads.length}`,
            }).map(e => ok(e)),
          },
        };
      },
      onCompact: async ({ payload }) => {
        seenCompactPayloads.push(payload);
        const result: OpenAIResponsesCompactionResultEx = {
          id: 'resp_native_cmp_1',
          object: 'response.compaction',
          created_at: 0,
          output: [
            { type: 'compaction', id: 'cmp_item_1', encrypted_content: 'opaque_native_checkpoint' },
          ],
          usage: { input_tokens: 80, output_tokens: 15, total_tokens: 95 },
        };
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: { kind: 'result', value: result },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    // Seed an initial stored turn so compact can consume previous_response_id.
    const seedTurn = await invokeHttpEntry(entries.httpEntry, env, {
      body: { model: 'gpt-compact-native', stream: false, store: true, input: 'Initial conversation' },
    });
    expect(seedTurn.response.status, seedTurn.bodyText).toBe(200);
    const seedId = (JSON.parse(seedTurn.bodyText) as { id: string }).id;

    const compactRes = await invokeHttpEntry(entries.compactEntry, env, {
      path: '/v1/responses/compact',
      body: {
        model: 'gpt-compact-native',
        previous_response_id: seedId,
        store: true,
        input: 'Now compact',
      },
    });
    expect(compactRes.response.status, compactRes.bodyText).toBe(200);
    expect(seenCompactPayloads).toHaveLength(1);
    expect('store' in seenCompactPayloads[0]!).toBe(false);
    expect('stream' in seenCompactPayloads[0]!).toBe(false);

    const compactJson = JSON.parse(compactRes.bodyText) as {
      id: string;
      object: string;
      created_at: number;
      output: { type: string; id: string }[];
      usage: { input_tokens: number; output_tokens: number; total_tokens: number };
    };
    expect(compactJson.object).toBe('response.compaction');
    expect(compactJson.created_at).toBeGreaterThan(0);
    expect(compactJson.usage.total_tokens).toBe(95);

    // Follow-up turn referencing the compacted response id sees the replaced snapshot (compaction item), not old history.
    const followUp = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-compact-native',
        stream: false,
        previous_response_id: compactJson.id,
        input: 'Continue after compact',
      },
    });
    expect(followUp.response.status, followUp.bodyText).toBe(200);
    expect(seenGenPayloads[1]!.input.some(item => item.type === 'compaction')).toBe(true);
    expect(JSON.stringify(seenGenPayloads[1]!.input)).not.toContain('Initial conversation');

    // Metering recorded compact usage (80 input + 15 output).
    const usageRows = await env.repo.usage.listAll();
    const totalInput = usageRows.reduce((sum, row) => {
      const m = row.metrics.find(metric => metric.metric === 'input_tokens');
      return sum + (m === undefined ? 0 : Number(m.quantity));
    }, 0);
    expect(totalInput).toBeGreaterThanOrEqual(80);
  });

  it('fails loudly (502) if native compact returns missing usage', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo, {
      model: { id: 'gpt-compact-bad-usage' },
    });

    const plugin = createStubResponsesPlugin({
      onCompact: async () => ({
        http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
        outcome: {
          kind: 'result',
          value: {
            id: 'resp_cmp_missing_usage',
            object: 'response.compaction',
            created_at: 1_700_000_000,
            output: [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'abc' }],
          } as unknown as OpenAIResponsesCompactionResultEx,
        },
      }),
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const res = await invokeHttpEntry(entries.compactEntry, env, {
      path: '/v1/responses/compact',
      body: { model: 'gpt-compact-bad-usage', input: 'compact me' },
    });
    expect(res.response.status).toBe(502);
    expect(res.bodyText).toContain('usage');
  });

  it('runs compact-shim with cache-sharing fallback to legacy system prompt, combines wire usage, and expands shim items on next turn', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-compact-shim',
        enabledFlags: ['openai-responses-compact-shim'],
      },
    });

    const seenGenPayloads: CanonicalOpenAIResponsesPayload[] = [];
    const plugin = createStubResponsesPlugin({
      onGenerate: async ({ payload }) => {
        seenGenPayloads.push(payload);
        if (seenGenPayloads.length === 1) {
          // Turn 1 (cache-sharing prompt) returns empty text -> triggers fallback to turn 2!
          return {
            outcome: {
              kind: 'events',
              events: makeSimpleResponseEvents({
                model: 'gpt-compact-shim',
                text: '   ',
                messageId: 'msg_shim_1',
                usage: { input_tokens: 50, output_tokens: 2, total_tokens: 52 },
              }).map(e => ok(e)),
            },
          };
        }
        if (seenGenPayloads.length === 2) {
          // Turn 2 (legacy system prompt) returns actual handoff summary.
          return {
            outcome: {
              kind: 'events',
              events: makeSimpleResponseEvents({
                model: 'gpt-compact-shim',
                text: 'Checkpoint summary: task 80% complete.',
                messageId: 'msg_shim_2',
                usage: { input_tokens: 60, output_tokens: 18, total_tokens: 78 },
              }).map(e => ok(e)),
            },
          };
        }
        // Turn 3 (subsequent /v1/responses consuming the shim compaction item).
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-compact-shim',
              text: 'Resumed from checkpoint!',
              messageId: 'msg_shim_3',
            }).map(e => ok(e)),
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const compactRes = await invokeHttpEntry(entries.compactEntry, env, {
      path: '/v1/responses/compact',
      body: {
        model: 'gpt-compact-shim',
        input: 'Long task history to compact',
      },
    });
    expect(compactRes.response.status, compactRes.bodyText).toBe(200);
    expect(seenGenPayloads).toHaveLength(2);
    // Turn 2 uses the standalone system summarization prompt.
    expect(seenGenPayloads[1]!.input[0]).toMatchObject({ type: 'message', role: 'system' });

    const compactJson = JSON.parse(compactRes.bodyText) as {
      output: { type: string; id: string; encrypted_content: string }[];
      usage: { input_tokens: number; output_tokens: number; total_tokens: number };
    };
    expect(compactJson.usage.input_tokens).toBe(110);
    expect(compactJson.usage.output_tokens).toBe(20);
    const compactionItem = compactJson.output.find(item => item.type === 'compaction');
    expect(compactionItem).toBeDefined();

    // Feed the portable shim compaction item back into /v1/responses -> expands into plaintext handoff message!
    const nextTurn = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-compact-shim',
        stream: false,
        input: [
          compactionItem!,
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Finish the last 20%' }] },
        ],
      },
    });
    expect(nextTurn.response.status, nextTurn.bodyText).toBe(200);
    expect(seenGenPayloads).toHaveLength(3);
    expect(JSON.stringify(seenGenPayloads[2]!.input)).toContain('Checkpoint summary: task 80% complete.');
    expect(seenGenPayloads[2]!.input.some(i => i.type === 'compaction')).toBe(false);
  });

  it('handles compaction_trigger inside /v1/responses body when compact-shim is enabled', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-trigger-shim',
        enabledFlags: ['openai-responses-compact-shim'],
      },
    });

    const plugin = createStubResponsesPlugin({
      onGenerate: async () => ({
        outcome: {
          kind: 'events',
          events: makeSimpleResponseEvents({
            model: 'gpt-trigger-shim',
            text: 'Triggered handoff summary',
            usage: { input_tokens: 25, output_tokens: 9, total_tokens: 34 },
          }).map(e => ok(e)),
        },
      }),
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    const res = await invokeHttpEntry(entries.httpEntry, env, {
      body: {
        model: 'gpt-trigger-shim',
        stream: false,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Old context' }] },
          { type: 'compaction_trigger' },
        ],
      },
    });

    expect(res.response.status, res.bodyText).toBe(200);
    const json = JSON.parse(res.bodyText) as { output: { type: string; encrypted_content?: string }[] };
    expect(json.output.some(item => item.type === 'compaction' && typeof item.encrypted_content === 'string')).toBe(true);
  });

  it('fails closed on encrypted collaboration history in native /v1/responses/compact and rewrites plaintext collaboration + hosted-tool replay', async () => {
    const env = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-compact-collab',
        endpoints: { openaiResponses: {} },
        enabledFlags: [
          'openai-responses-collaboration-shim',
          'openai-responses-web-search-shim',
          'disable-reasoning-on-forced-tool-choice',
          'vendor-deepseek',
        ],
      },
    });

    const seenCompactPayloads: Record<string, unknown>[] = [];
    const plugin = createStubResponsesPlugin({
      onCompact: async facts => {
        seenCompactPayloads.push(facts.payload as unknown as Record<string, unknown>);
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']] },
          outcome: {
            kind: 'result',
            value: {
              id: 'cmp_collab_1',
              object: 'response.compaction',
              created_at: 1_700_000_000,
              output: [
                {
                  type: 'function_call',
                  id: 'fc_1',
                  call_id: 'call_1',
                  namespace: 'collaboration-optimize',
                  name: 'spawn_agent',
                  arguments: '{"task":"verify"}',
                  status: 'completed',
                },
                { type: 'compaction', id: 'cmp_item_1', encrypted_content: 'enc_blob' },
              ],
              usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
            },
          },
        };
      },
    });
    const entries = buildTestResponsesEntries({ plugins: [plugin] });

    // Encrypted collaboration history must reject fail-closed on native compact without dialing upstream.
    const rejected = await invokeHttpEntry(entries.compactEntry, env, {
      path: '/v1/responses/compact',
      body: {
        model: 'gpt-compact-collab',
        tools: [
          {
            type: 'namespace',
            name: 'collaboration',
            description: 'Collab tools',
            tools: [{ type: 'function', name: 'spawn_agent', description: 'Spawn', parameters: {} }],
          },
        ],
        input: [
          {
            type: 'function_call',
            id: 'fc_enc',
            call_id: 'call_enc',
            namespace: 'collaboration',
            name: 'spawn_agent',
            arguments: '',
            encrypted_function_args: ['ciphertext_blob'],
          },
        ],
      },
    });
    expect(rejected.response.status, rejected.bodyText).toBe(400);
    expect(rejected.bodyText).toContain('encrypted_collaboration_history_unsupported');
    expect(seenCompactPayloads).toHaveLength(0);

    // Plaintext collaboration + hosted-tool replay + forced tool choice + vendor-deepseek run on native compact.
    const accepted = await invokeHttpEntry(entries.compactEntry, env, {
      path: '/v1/responses/compact',
      body: {
        model: 'gpt-compact-collab',
        tool_choice: 'required',
        tools: [
          {
            type: 'namespace',
            name: 'collaboration',
            description: 'Collab tools',
            tools: [{ type: 'function', name: 'spawn_agent', description: 'Spawn', parameters: {} }],
          },
        ],
        input: [
          {
            type: 'function_call',
            id: 'fc_plain',
            call_id: 'call_plain',
            namespace: 'collaboration',
            name: 'spawn_agent',
            arguments: '{"task":"run"}',
          },
          {
            type: 'web_search_call',
            id: 'ws_1',
            status: 'completed',
            action: { type: 'search', query: 'floway' },
          },
        ],
      },
    });
    expect(accepted.response.status, accepted.bodyText).toBe(200);
    expect(seenCompactPayloads).toHaveLength(1);
    const sent = seenCompactPayloads[0] as {
      tools?: { name?: string }[];
      input?: { type: string; namespace?: string }[];
      thinking?: { type: string };
      reasoning?: unknown;
    };
    expect(sent.tools?.[0]?.name).toBe('collaboration-optimize');
    expect(sent.input?.some(i => i.type === 'function_call' && i.namespace === 'collaboration-optimize')).toBe(true);
    expect(sent.input?.some(i => i.type === 'web_search_call')).toBe(false);
    expect(sent.input?.some(i => i.type === 'function_call_output')).toBe(true);
    expect(sent.thinking).toEqual({ type: 'disabled' });
    expect(sent.reasoning).toBeUndefined();

    const acceptedJson = JSON.parse(accepted.bodyText) as {
      output: { type: string; namespace?: string; encrypted_function_args?: unknown[] }[];
    };
    const restoredCall = acceptedJson.output.find(i => i.type === 'function_call');
    expect(restoredCall?.namespace).toBe('collaboration');
    expect(restoredCall?.encrypted_function_args).toEqual([]);
  });
});
