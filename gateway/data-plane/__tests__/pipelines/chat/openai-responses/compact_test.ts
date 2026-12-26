import { describe, expect, it, vi } from 'vitest';

import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import {
  invokeHttpEntry,
  makeSimpleResponseEvents,
  seedUpstreamModel,
  withStubResponses,
} from './fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { TextValue } from '@floway-dev/json-shared';
import { ok } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
} from '@floway-dev/protocols/openai-responses';
import { operationOk } from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

describe('OpenAI Responses /v1/responses/compact and compaction_trigger', () => {
  it('dispatches native /v1/responses/compact without a dummy stream flag, strips store/stream, meters usage, and replaces session snapshot', async () => {
    const env = createTestPipelineEnv({
      auth: { clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }) },
    });
    await env.repo.apiKeys.save(env.services.auth.apiKey);
    await seedUpstreamModel(env.repo, {
      model: { id: 'gpt-compact-native', endpoints: { openaiResponses: {} } },
    });

    const seenCompactPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    const seenGenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];

    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenGenPayloads.push(payload);
        return {
          response: {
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
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, result),
        };
      },
    }, async () => {
      // Seed an initial stored turn so compact can consume previous_response_id.
      const seedTurn = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: { model: 'gpt-compact-native', stream: false, store: true, input: 'Initial conversation' },
      });
      expect(seedTurn.response.status, seedTurn.bodyText).toBe(200);
      const seedId = (JSON.parse(seedTurn.bodyText) as { id: string }).id;

      const compactRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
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
      expect('model' in seenCompactPayloads[0]!).toBe(false);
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
      const followUp = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
    });

    // Metering recorded compact usage (80 input + 15 output).
    const usageRows = await env.repo.usage.listAll();
    const totalInput = usageRows.reduce((sum, row) => {
      const m = row.metrics.find(metric => metric.metric === 'input_tokens');
      return sum + (m === undefined ? 0 : Number(m.quantity));
    }, 0);
    expect(totalInput).toBeGreaterThanOrEqual(80);
  });

  it('fails loudly (502) if native compact returns missing usage', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: { id: 'gpt-compact-bad-usage' },
    });

    const res = await withStubResponses({
      onCompact: async () => {
        const result: OpenAIResponsesCompactionResultEx = {
          id: 'resp_cmp_missing_usage',
          object: 'response.compaction',
          created_at: 1_700_000_000,
          output: [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'abc' }],
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        };
        delete (result as { usage?: unknown }).usage;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, result),
        };
      },
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
      path: '/v1/responses/compact',
      body: { model: 'gpt-compact-bad-usage', input: 'compact me' },
    }));
    expect(res.response.status).toBe(502);
    expect(res.bodyText).toContain('usage');
  });

  it('runs compact-shim with cache-sharing fallback to legacy system prompt, combines wire usage, and expands shim items on next turn', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-compact-shim',
        options: stubUpstreamOptions({ openaiResponsesCompaction: 'shim' }),
      },
    });

    const seenGenPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    await withStubResponses({
      onGenerate: async ({ payload }) => {
        seenGenPayloads.push(payload);
        if (seenGenPayloads.length === 1) {
          // Turn 1 (cache-sharing prompt) returns empty text -> triggers fallback to turn 2!
          return {
            response: {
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
            response: {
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
          head: { status: 200, headers: [['content-type', 'application/json']] },
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-compact-shim',
              text: 'Resumed from checkpoint!',
              messageId: 'msg_shim_3',
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const compactRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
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
      const nextTurn = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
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
  });

  it('handles compaction_trigger inside /v1/responses body when compact-shim is enabled', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-trigger-shim',
        options: stubUpstreamOptions({ openaiResponsesCompaction: 'shim' }),
      },
    });

    const res = await withStubResponses({
      onGenerate: async () => ({
        response: {
          kind: 'events',
          events: makeSimpleResponseEvents({
            model: 'gpt-trigger-shim',
            text: 'Triggered handoff summary',
            usage: { input_tokens: 25, output_tokens: 9, total_tokens: 34 },
          }).map(e => ok(e)),
        },
      }),
    }, async () => await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
      body: {
        model: 'gpt-trigger-shim',
        stream: false,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Old context' }] },
          { type: 'compaction_trigger' },
        ],
      },
    }));

    expect(res.response.status, res.bodyText).toBe(200);
    const json = JSON.parse(res.bodyText) as { output: { type: string; encrypted_content?: string }[] };
    expect(json.output.some(item => item.type === 'compaction' && typeof item.encrypted_content === 'string')).toBe(true);
  });

  it('rewrites plaintext collaboration input, hosted-tool replay, and vendor-deepseek shaping on native /v1/responses/compact', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-compact-collab',
        endpoints: { openaiResponses: {} },
        options: stubUpstreamOptions({
          openaiResponsesCollaboration: 'shim',
          openaiResponsesWebSearch: 'shim',
          vendorDialect: 'deepseek',
        }),
      },
    });

    const seenCompactPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];
    await withStubResponses({
      onCompact: async req => {
        seenCompactPayloads.push(req.payload);
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            id: 'cmp_collab_1',
            object: 'response.compaction',
            created_at: 1_700_000_000,
            output: [
              { type: 'compaction', id: 'cmp_item_1', encrypted_content: 'enc_blob' },
            ],
            usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 },
          }),
        };
      },
    }, async () => {
      const accepted = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
        path: '/v1/responses/compact',
        body: {
          model: 'gpt-compact-collab',
          reasoning: { effort: 'none' },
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
      const sent = seenCompactPayloads[0] as CanonicalOpenAIResponsesPayload & { thinking?: { type: string } };
      expect(sent.input.some(i => i.type === 'function_call' && 'namespace' in i && i.namespace === 'collaboration-optimize')).toBe(true);
      expect(sent.input.some(i => i.type === 'web_search_call')).toBe(false);
      expect(sent.input.some(i => i.type === 'function_call_output')).toBe(true);
      expect(sent.thinking).toEqual({ type: 'disabled' });
      expect(sent.reasoning).toBeUndefined();
    });
  });

  it('runs custom-tool, hosted-tool prep, and usage normalization on native compact while keeping neutral TTFT and CompactResource shape', async () => {
    const env = createTestPipelineEnv();
    const config = vi.spyOn(env.repo.webSearchConfig, 'get');
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-compact-unified',
        endpoints: { openaiResponses: {} },
        options: stubUpstreamOptions({
          openaiResponsesCustomTools: 'shim',
          openaiResponsesWebSearch: 'shim',
          usageCachedTokensAccounting: 'exclusive',
        }),
      },
    });

    const seenCompactPayloads: CanonicalOpenAIResponsesPayload<TextValue>[] = [];

    await withStubResponses({
      onCompact: async ({ payload }) => {
        seenCompactPayloads.push(payload);
        const result: OpenAIResponsesCompactionResultEx = {
          id: 'resp_cmp_unified',
          object: 'response.compaction',
          created_at: 0,
          output: [
            { type: 'compaction', id: 'cmp_u_1', encrypted_content: 'opaque_u_1' },
            {
              type: 'message',
              id: 'msg_retained_1',
              role: 'assistant',
              status: 'completed',
              content: [{ type: 'output_text', text: 'Retained assistant reply', annotations: [] }],
            },
            {
              type: 'function_call',
              id: 'fc_custom_1',
              call_id: 'call_custom_1',
              name: 'apply_patch',
              arguments: '{"input":"*** Begin Patch\\n*** End Patch"}',
              status: 'completed',
            },
          ],
          usage: {
            input_tokens: 30,
            input_tokens_details: { cached_tokens: 70 },
            output_tokens: 20,
            total_tokens: 120,
          },
        };
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, result),
        };
      },
    }, async () => {
      const compactRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
        path: '/v1/responses/compact',
        body: {
          model: 'gpt-compact-unified',
          tools: [
            { type: 'custom', name: 'apply_patch', description: 'Apply patch', format: { type: 'text' } },
            { type: 'web_search' },
          ],
          input: 'compact',
        },
      });

      expect(compactRes.response.status, compactRes.bodyText).toBe(200);
      expect(compactRes.response.headers.get('x-floway-reasoning-included')).toBeNull();
      expect(seenCompactPayloads).toHaveLength(1);

      const sent = seenCompactPayloads[0]!;
      expect(sent.tools?.some(t => t.type === 'custom')).toBe(false);
      expect(sent.tools?.some(t => t.type === 'web_search')).toBe(false);
      expect(config).not.toHaveBeenCalled();

      const compactJson = JSON.parse(compactRes.bodyText) as Record<string, unknown> & {
        output: Array<Record<string, unknown>>;
        usage: { input_tokens: number; output_tokens: number; total_tokens: number; input_tokens_details: { cached_tokens: number } };
      };
      expect(compactJson.object).toBe('response.compaction');
      expect('temperature' in compactJson).toBe(false);
      expect('tools' in compactJson).toBe(false);
      expect('truncation' in compactJson).toBe(false);
      expect('store' in compactJson).toBe(false);
      expect(compactJson.usage.input_tokens).toBe(100);
      expect(compactJson.usage.input_tokens_details.cached_tokens).toBe(70);
      expect(compactJson.output.find(i => i.type === 'custom_tool_call')).toMatchObject({
        type: 'custom_tool_call',
        id: 'ctc_custom_1',
        call_id: 'call_custom_1',
        name: 'apply_patch',
        input: '*** Begin Patch\n*** End Patch',
      });
    });

    // Unary compact suppresses streaming TTFT/TPOT metering even when a real
    // `outbound.dialStartedAt` is present and output retains an assistant
    // `message` item (which matches `isOpenAIResponsesFirstOutputToken`).
    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]!.requests).toBe(1);
    expect(perfRows[0]!.neutral).toBe(1);
    expect(perfRows[0]!.ttftSamplesOk).toBe(0);
    expect(perfRows[0]!.tpotSamples).toBe(0);
  });

  it('decrypts native /v1/responses/compact output via unified compact stage and sums usage', async () => {
    const env = createTestPipelineEnv();
    await seedUpstreamModel(env.repo, {
      model: {
        id: 'gpt-compact-decrypt',
        endpoints: { openaiResponses: {} },
        options: stubUpstreamOptions({
          openaiResponsesCompaction: 'native-decrypt',
        }),
      },
    });

    let compactCalls = 0;
    let replayCalls = 0;

    await withStubResponses({
      onCompact: async () => {
        compactCalls += 1;
        return {
          response: operationOk({ status: 200, headers: [['content-type', 'application/json']] }, {
            id: 'resp_cmp_enc',
            object: 'response.compaction',
            created_at: 1_700_000_000,
            output: [{ type: 'compaction', id: 'cmp_enc_1', encrypted_content: 'upstream_opaque_cipher' }],
            usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
          }),
        };
      },
      onGenerate: async ({ payload }) => {
        replayCalls += 1;
        if (replayCalls === 1) {
          expect(payload.input.some(i => i.type === 'compaction' && i.encrypted_content === 'upstream_opaque_cipher')).toBe(true);
          return {
            response: {
              kind: 'events',
              events: makeSimpleResponseEvents({
                model: 'gpt-compact-decrypt',
                text: 'Decrypted checkpoint plaintext',
                usage: { input_tokens: 40, output_tokens: 15, total_tokens: 55 },
              }).map(e => ok(e)),
            },
          };
        }
        expect(JSON.stringify(payload.input)).toContain('Decrypted checkpoint plaintext');
        return {
          response: {
            kind: 'events',
            events: makeSimpleResponseEvents({
              model: 'gpt-compact-decrypt',
              text: 'Continued from decrypted checkpoint',
            }).map(e => ok(e)),
          },
        };
      },
    }, async () => {
      const compactRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
        path: '/v1/responses/compact',
        body: { model: 'gpt-compact-decrypt', input: 'Long history' },
      });
      expect(compactRes.response.status, compactRes.bodyText).toBe(200);
      expect(compactCalls).toBe(1);
      expect(replayCalls).toBe(1);

      const compactJson = JSON.parse(compactRes.bodyText) as {
        output: Array<{ type: string; encrypted_content?: string }>;
        usage: { input_tokens: number; output_tokens: number; total_tokens: number };
      };
      expect(compactJson.usage.input_tokens).toBe(140);
      expect(compactJson.usage.output_tokens).toBe(35);
      expect(compactJson.usage.total_tokens).toBe(175);
      const item = compactJson.output.find(i => i.type === 'compaction');
      expect(item).toBeDefined();
      expect(item!.encrypted_content).not.toBe('upstream_opaque_cipher');

      const nextRes = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-compact-decrypt',
          stream: false,
          input: [item as never, { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Next' }] }],
        },
      });
      expect(nextRes.response.status, nextRes.bodyText).toBe(200);
      expect(replayCalls).toBe(2);
    });
  });
});
