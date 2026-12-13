import { describe, expect, it, vi } from 'vitest';

import { invokeHttpEntry, seedUpstreamModel } from './fixtures.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCustomUpstreamConfig,
} from '../../common/test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import type { OpenAIResponsesOutputItemEx } from '@floway-dev/protocols/openai-responses';
import { jsonResponse, sseResponse, withMockedFetch } from '@floway-dev/test-utils';

const sseFor = (options: {
  readonly responseId: string;
  readonly output: readonly OpenAIResponsesOutputItemEx[];
  readonly previousResponseId?: string;
}): Response => {
  const baseResponse = {
    id: options.responseId,
    object: 'response',
    model: 'gpt-test-wire',
    error: null,
    incomplete_details: null,
    ...(options.previousResponseId !== undefined ? { previous_response_id: options.previousResponseId } : {}),
  };
  let seq = 0;
  const events: Record<string, unknown>[] = [
    { type: 'response.created', sequence_number: seq++, response: { ...baseResponse, status: 'in_progress', output: [] } },
    { type: 'response.in_progress', sequence_number: seq++, response: { ...baseResponse, status: 'in_progress', output: [] } },
  ];
  for (const [outputIndex, item] of options.output.entries()) {
    if (item.type === 'message' && item.role === 'assistant' && item.content[0]?.type === 'output_text') {
      const text = item.content[0].text;
      events.push(
        { type: 'response.output_item.added', sequence_number: seq++, output_index: outputIndex, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', sequence_number: seq++, item_id: item.id, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', sequence_number: seq++, item_id: item.id, output_index: outputIndex, content_index: 0, delta: text },
        { type: 'response.output_text.done', sequence_number: seq++, item_id: item.id, output_index: outputIndex, content_index: 0, text },
        { type: 'response.content_part.done', sequence_number: seq++, item_id: item.id, output_index: outputIndex, content_index: 0, part: { type: 'output_text', text, annotations: [] } },
        { type: 'response.output_item.done', sequence_number: seq++, output_index: outputIndex, item },
      );
    } else {
      events.push(
        { type: 'response.output_item.added', sequence_number: seq++, output_index: outputIndex, item },
        { type: 'response.output_item.done', sequence_number: seq++, output_index: outputIndex, item },
      );
    }
  }
  events.push({
    type: 'response.completed',
    sequence_number: seq++,
    response: {
      ...baseResponse,
      status: 'completed',
      output: [...options.output],
      usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
    },
  });
  return sseResponse(events.map(ev => `event: ${ev.type as string}\ndata: ${JSON.stringify(ev)}\n\n`).join(''));
};

const textMessage = (id: string, text: string): OpenAIResponsesOutputItemEx => ({
  type: 'message',
  id,
  role: 'assistant',
  status: 'completed',
  content: [{ type: 'output_text', text, annotations: [] }],
});

describe('OpenAI Responses stateful egress end-to-end integration', () => {
  const statefulConfig = (retentionSeconds = 3600) =>
    makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: retentionSeconds });

  it('scopes state per API key, decouples store:false read/write, and scrubs injected upstream previous_response_id for stateless and ingress-stateful clients', async () => {
    const keyA = makeTestApiKey({ id: 'key_a', key: 'sk-a', serverSecret: '11'.repeat(32) });
    const keyB = makeTestApiKey({ id: 'key_b', key: 'sk-b', serverSecret: '22'.repeat(32) });
    const envA = createTestPipelineEnv({
      auth: {
        apiKey: keyA,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
    });
    const envB = createTestPipelineEnv({ auth: { apiKey: keyB }, repo: envA.repo });
    await envA.repo.apiKeys.save(keyA);
    await envA.repo.clientSettings.save('key', keyA.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(envA.repo, { config: statefulConfig(3600) });

    const upsertedRecords: { readonly apiKeyId: string; readonly prefixHash: string }[] = [];
    const originalUpsert = envA.repo.upstreamResponsesState.upsert.bind(envA.repo.upstreamResponsesState);
    vi.spyOn(envA.repo.upstreamResponsesState, 'upsert').mockImplementation(async record => {
      upsertedRecords.push({ apiKeyId: record.apiKeyId, prefixHash: record.prefixHash });
      await originalUpsert(record);
    });

    const wireBodies: Record<string, unknown>[] = [];
    await withMockedFetch(async request => {
      const parsed = await request.json() as Record<string, unknown>;
      wireBodies.push(parsed);
      const n = wireBodies.length;
      const prev = typeof parsed.previous_response_id === 'string' ? parsed.previous_response_id : undefined;
      return sseFor({
        responseId: `resp_up_${n}`,
        output: [textMessage(`msg_up_${n}`, `Ans ${n}`)],
        ...(prev !== undefined ? { previousResponseId: prev } : {}),
      });
    }, async () => {
      const s1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envA, {
        body: { model: 'gpt-test', stream: false, input: 'Shared prompt' },
      });
      expect(s1.response.status, s1.bodyText).toBe(200);
      expect(wireBodies[0]!.previous_response_id).toBeUndefined();

      const s2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envA, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          input: [
            { type: 'message', role: 'user', content: 'Shared prompt' },
            { type: 'message', role: 'assistant', content: 'Ans 1' },
            { type: 'message', role: 'user', content: 'Stateless 2' },
          ],
        },
      });
      expect(s2.response.status, s2.bodyText).toBe(200);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_up_1');
      expect((JSON.parse(s2.bodyText) as { previous_response_id: string | null }).previous_response_id).toBeNull();

      const keyBTurn = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envB, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Shared prompt' },
            { type: 'message', role: 'assistant', content: 'Ans 1' },
            { type: 'message', role: 'user', content: 'From key B' },
          ],
        },
      });
      expect(keyBTurn.response.status, keyBTurn.bodyText).toBe(200);
      expect(wireBodies[2]!.previous_response_id).toBeUndefined();

      const g1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envA, {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Stateful 1' },
      });
      const g1Id = (JSON.parse(g1.bodyText) as { id: string }).id;
      const g2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envA, {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: g1Id, input: 'Stateful 2' },
      });
      expect(g2.response.status, g2.bodyText).toBe(200);
      expect(wireBodies[4]!.previous_response_id).toBe('resp_up_4');
      expect((JSON.parse(g2.bodyText) as { previous_response_id: string | null }).previous_response_id).toBe(g1Id);

      for (const record of upsertedRecords) {
        expect(record.prefixHash).toMatch(/^v2:[0-9a-f]{64}$/);
      }
    });

    // Separate deterministic run verifying identical prompt + identical upstream reply
    // under two distinct serverSecrets produces distinct stored `v2:` prefix hashes.
    const sameReplyHashes: string[] = [];
    const envSecretA = createTestPipelineEnv({
      auth: { apiKey: makeTestApiKey({ id: 'key_sec_a', key: 'sk-sec-a', serverSecret: 'aa'.repeat(32) }) },
    });
    const envSecretB = createTestPipelineEnv({
      auth: { apiKey: makeTestApiKey({ id: 'key_sec_b', key: 'sk-sec-b', serverSecret: 'bb'.repeat(32) }) },
      repo: envSecretA.repo,
    });
    await seedUpstreamModel(envSecretA.repo, { config: statefulConfig(3600) });
    const origSecretUpsert = envSecretA.repo.upstreamResponsesState.upsert.bind(envSecretA.repo.upstreamResponsesState);
    vi.spyOn(envSecretA.repo.upstreamResponsesState, 'upsert').mockImplementation(async record => {
      sameReplyHashes.push(record.prefixHash);
      await origSecretUpsert(record);
    });
    await withMockedFetch(async () => sseFor({
      responseId: 'resp_identical',
      output: [textMessage('msg_identical', 'Identical reply')],
    }), async () => {
      const rA = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envSecretA, {
        body: { model: 'gpt-test', stream: false, input: 'Identical prompt' },
      });
      expect(rA.response.status, rA.bodyText).toBe(200);
      const rB = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envSecretB, {
        body: { model: 'gpt-test', stream: false, input: 'Identical prompt' },
      });
      expect(rB.response.status, rB.bodyText).toBe(200);
    });
    expect(sameReplyHashes).toHaveLength(2);
    expect(sameReplyHashes[0]).toMatch(/^v2:[0-9a-f]{64}$/);
    expect(sameReplyHashes[1]).toMatch(/^v2:[0-9a-f]{64}$/);
    expect(sameReplyHashes[0]).not.toBe(sameReplyHashes[1]);
  });

  it('cascade-deletes 2-hop ancestors on pre-stream mismatch, retries full payload, and preserves both exchanges in dump archive', async () => {
    const apiKey = makeTestApiKey({ dumpRetentionSeconds: 3600 });
    const envBase = createTestPipelineEnv({ auth: { apiKey } });
    await seedUpstreamModel(envBase.repo, { config: statefulConfig(3600) });

    const wireBodies: Record<string, unknown>[] = [];
    const makeEnv = () => createTestPipelineEnv({ auth: { apiKey }, repo: envBase.repo });

    await withMockedFetch(async request => {
      const parsed = await request.json() as Record<string, unknown>;
      wireBodies.push(parsed);
      const n = wireBodies.length;
      if (n === 3) {
        return jsonResponse({
          error: {
            message: "Previous response with id 'resp_wire_2' not found.",
            type: 'invalid_request_error',
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          },
        }, 400);
      }
      return sseFor({
        responseId: `resp_wire_${n}`,
        output: [textMessage(`msg_${n}`, `Wire reply ${n}`)],
      });
    }, async () => {
      const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: { model: 'gpt-test', stream: false, input: 'Wire Q1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);

      const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Wire Q1' },
            { type: 'message', role: 'assistant', content: 'Wire reply 1' },
            { type: 'message', role: 'user', content: 'Wire Q2' },
          ],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_wire_1');

      const envTurn3 = makeEnv();
      const t3 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, envTurn3, {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Wire Q1' },
            { type: 'message', role: 'assistant', content: 'Wire reply 1' },
            { type: 'message', role: 'user', content: 'Wire Q2' },
            { type: 'message', role: 'assistant', content: 'Wire reply 2' },
            { type: 'message', role: 'user', content: 'Wire Q3' },
          ],
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(wireBodies).toHaveLength(4);
      expect(wireBodies[2]!.previous_response_id).toBe('resp_wire_2');
      expect(wireBodies[3]!.previous_response_id).toBeUndefined();
      expect(wireBodies[3]!.input).toHaveLength(5);

      expect(envTurn3.dumpStubs.stored).toHaveLength(1);
      const dumped = envTurn3.dumpStubs.stored[0]!.record;
      expect(dumped.meta.status).toBe(200);
      expect(dumped.meta.error).toBeNull();
      expect(dumped.capture?.exchanges).toHaveLength(2);
      expect(dumped.capture?.exchanges?.[0]?.response?.status).toBe(400);
      expect(dumped.capture?.exchanges?.[1]?.response?.status).toBe(200);

      const branchAfterCascade = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          input: [
            { type: 'message', role: 'user', content: 'Wire Q1' },
            { type: 'message', role: 'assistant', content: 'Wire reply 1' },
            { type: 'message', role: 'user', content: 'Wire Q2-alt' },
          ],
        },
      });
      expect(branchAfterCascade.response.status).toBe(200);
      expect(wireBodies[4]!.previous_response_id).toBeUndefined();
    });
  });

  it('re-anchors chain root after inline compaction with ingress stateful chaining and activates stateful egress for translated Chat Completions', async () => {
    const apiKey = makeTestApiKey();
    const env = createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
    });
    await env.repo.apiKeys.save(apiKey);
    await env.repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(env.repo, { config: statefulConfig(3600) });

    const wireBodies: Record<string, unknown>[] = [];
    await withMockedFetch(async request => {
      const parsed = await request.json() as Record<string, unknown>;
      wireBodies.push(parsed);
      const n = wireBodies.length;
      if (n === 1) {
        return sseFor({
          responseId: 'resp_compact_1',
          output: [
            { type: 'compaction', id: 'cmp_up_1', encrypted_content: 'raw_cmp_blob' },
            textMessage('msg_cmp_1', 'Compacted reply'),
          ],
        });
      }
      if (n === 3) {
        return sseFor({
          responseId: 'resp_up_3',
          output: [
            { type: 'reasoning', id: 'rs_up_3', summary: [], encrypted_content: 'enc_up_3' },
            textMessage('msg_up_3a', 'Turn '),
            textMessage('msg_up_3b', 'reply 3'),
          ],
        });
      }
      return sseFor({
        responseId: `resp_up_${n}`,
        output: [textMessage(`msg_up_${n}`, `Turn reply ${n}`)],
      });
    }, async () => {
      const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Long history' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Body = JSON.parse(t1.bodyText) as { id: string; output: OpenAIResponsesOutputItemEx[] };
      expect(t1Body.output[0]!.type).toBe('compaction');

      const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Body.id,
          input: 'After compaction',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_compact_1');
      expect(wireBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'After compaction' }]);

      const chat1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
        path: '/v1/chat/completions',
        body: {
          model: 'gpt-test',
          stream: false,
          messages: [{ role: 'user', content: 'Chat turn 1' }],
        },
      });
      expect(chat1.response.status, chat1.bodyText).toBe(200);
      expect(wireBodies[2]!.previous_response_id).toBeUndefined();

      const chat2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiChatCompletions, env, {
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
      expect(wireBodies[3]!.previous_response_id).toBe('resp_up_3');
      expect(wireBodies[3]!.input).toEqual([{ type: 'message', role: 'user', content: 'Chat turn 2' }]);
    });
  });
});
