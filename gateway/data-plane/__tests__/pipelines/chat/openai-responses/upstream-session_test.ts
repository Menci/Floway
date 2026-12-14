import { describe, expect, it, vi } from 'vitest';

import { invokeHttpEntry, seedUpstreamModel } from './fixtures.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCustomUpstreamConfig,
  makeTestUpstreamModel,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { createStream, ok, type Result } from '@floway-dev/pipeline';
import {
  createAnthropicMessagesUsage,
  toAnthropicMessagesUsageDeltaEx,
  type AnthropicMessagesPayloadEx,
  type AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import { encodeBase64, isLazyText, type TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx, GeminiGenerateContentStreamEvent } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEventEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesOutputItemEx } from '@floway-dev/protocols/openai-responses';
import { jsonResponse, MemoryFileStore, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { operationOk, type OperationStreamError } from '@floway-dev/upstream';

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

  it('matches Mode 2 stateful prefix with 0 FileStore reads on lazy v2 items and streams byte-identically on mismatch fallback', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_lazy_e2e', key: 'sk-lazy-e2e', serverSecret: '33'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, { config: statefulConfig(3600) });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    // > 32 KiB canonical Base64 PNG payload + > 32 KiB UTF-8 text with escapes & multibyte chars.
    const pngBytes = new Uint8Array(36 * 1024);
    pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    for (let i = 8; i < pngBytes.length; i++) pngBytes[i] = (i * 37 + 13) & 0xff;
    const largeImageUrl = `data:image/png;base64,${encodeBase64(pngBytes)}`;
    const largeUtf8Text = `Header "quoted" \\ path\n中文😀\t${'large-lazy-context-line\n'.repeat(2_000)}`;

    const wireBodies: Record<string, unknown>[] = [];
    const getSpy = vi.spyOn(files, 'get');
    const getStreamSpy = vi.spyOn(files, 'getStream');

    await withMockedFetch(async request => {
      const parsed = await request.json() as Record<string, unknown>;
      wireBodies.push(parsed);
      const n = wireBodies.length;
      if (n === 3) {
        return jsonResponse({
          error: {
            message: "Previous response with id 'resp_up_2' not found.",
            type: 'invalid_request_error',
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          },
        }, 400);
      }
      const prev = typeof parsed.previous_response_id === 'string' ? parsed.previous_response_id : undefined;
      return sseFor({
        responseId: `resp_up_${n}`,
        output: [textMessage(`msg_up_${n}`, `Reply ${n}`)],
        ...(prev !== undefined ? { previousResponseId: prev } : {}),
      });
    }, async () => {
      // Turn 1: large image + large UTF-8 text stored via responses_items v2 blobs & chained upstream.
      const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          input: [{
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_image', image_url: largeImageUrl },
              { type: 'input_text', text: largeUtf8Text },
            ],
          }],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(wireBodies).toHaveLength(1);
      expect(wireBodies[0]!.previous_response_id).toBeUndefined();

      // Verify blobs were spilled to FileStore and adopted in responses_item_blobs.
      const blobCount = (await db.prepare('SELECT COUNT(*) AS count FROM responses_item_blobs').first<{ count: number }>())?.count;
      expect(blobCount).toBe(2);

      // Turn 2: Mode 2 stateful hit must perform ZERO FileStore reads!
      getSpy.mockClear();
      getStreamSpy.mockClear();
      const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          input: 'Tiny follow-up 2',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      const t2Id = (JSON.parse(t2.bodyText) as { id: string }).id;
      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(getStreamSpy).toHaveBeenCalledTimes(0);
      expect(wireBodies).toHaveLength(2);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_up_1');
      expect(wireBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'Tiny follow-up 2' }]);

      // Turn 3: Upstream previous_response_not_found triggers stateless retry,
      // streaming spilled blobs from FileStore via getStream and sending exact byte-identical full payload!
      getSpy.mockClear();
      getStreamSpy.mockClear();
      const t3 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t2Id,
          input: 'Follow-up after eviction 3',
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(wireBodies).toHaveLength(4);
      // Attempt 1 hit upstream with resp_up_2 and tiny delta (400 mismatch).
      expect(wireBodies[2]!.previous_response_id).toBe('resp_up_2');
      expect(wireBodies[2]!.input).toEqual([{ type: 'message', role: 'user', content: 'Follow-up after eviction 3' }]);
      // Attempt 2 fell back statelessly, streamed both blobs via getStream (0 buffered get() calls), and sent exact original bytes!
      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(getStreamSpy).toHaveBeenCalledTimes(2);
      expect(wireBodies[3]!.previous_response_id).toBeUndefined();
      const retryInput = wireBodies[3]!.input as Array<{
        type: string;
        role?: string;
        content?: unknown;
      }>;
      expect(retryInput).toHaveLength(5);
      expect(retryInput[0]!.content).toEqual([
        { type: 'input_image', image_url: largeImageUrl },
        { type: 'input_text', text: largeUtf8Text },
      ]);
      expect(retryInput[4]).toEqual({ type: 'message', role: 'user', content: 'Follow-up after eviction 3' });
    });
  });

  it('propagates hydrated LazyText text and data-URL images through route-target without loading before upstream dispatch across Anthropic, Gemini, and Chat Completions', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_lazy_xproto_no_mat', key: 'sk-lazy-xproto-no-mat', serverSecret: '45'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      config: statefulConfig(0),
      model: {
        id: 'claude-only',
        upstreamModelId: 'claude-only-wire',
        endpoints: { anthropicMessages: {} },
      },
      extraModels: [
        {
          id: 'gemini-only',
          upstreamModelId: 'gemini-only-wire',
          endpoints: { geminiGenerateContent: {} },
        },
        {
          id: 'chat-only',
          upstreamModelId: 'chat-only-wire',
          endpoints: { openaiChatCompletions: {} },
        },
      ],
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const largeText = `Cross-protocol lazy text 中文\n${'segment-content-line\n'.repeat(2_000)}`;
    const imageBytes = new Uint8Array(36 * 1024);
    for (let i = 0; i < imageBytes.length; i++) imageBytes[i] = (i * 17 + 9) & 0xff;
    const largeImageUrl = `data:image/png;base64,${encodeBase64(imageBytes)}`;

    const seenAnthropic: AnthropicMessagesPayloadEx<TextValue>[] = [];
    const seenGemini: GeminiGenerateContentPayloadEx<TextValue>[] = [];
    const seenChat: OpenAIChatCompletionsPayloadEx<TextValue>[] = [];
    const getSpy = vi.spyOn(files, 'get');

    await withUpstreamHandlers({
      custom: {
        anthropicMessages: async (req, scope) => {
          seenAnthropic.push(req.payload);
          const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              type: 'message_start',
              message: {
                id: `msg_${seenAnthropic.length}`,
                type: 'message',
                role: 'assistant',
                model: 'claude-only-wire',
                content: [],
                stop_reason: null,
                stop_details: null,
                container: null,
                stop_sequence: null,
                usage: createAnthropicMessagesUsage(10, 0),
              },
            });
            yield ok({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '', citations: null } });
            yield ok({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Anthropic reply ${seenAnthropic.length}` } });
            yield ok({ type: 'content_block_stop', index: 0 });
            yield ok({ type: 'message_delta', delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null }, usage: toAnthropicMessagesUsageDeltaEx(createAnthropicMessagesUsage(10, 4)) });
            yield ok({ type: 'message_stop' });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
        geminiGenerateContent: async (req, scope) => {
          seenGemini.push(req.payload);
          const stream = createStream<Result<GeminiGenerateContentStreamEvent, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              candidates: [{
                index: 0,
                content: { role: 'model', parts: [{ text: `Gemini reply ${seenGemini.length}` }] },
                finishReason: 'STOP',
              }],
              usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
        openaiChatCompletions: async (req, scope) => {
          seenChat.push(req.payload);
          const stream = createStream<Result<OpenAIChatCompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: `chatcmpl_${seenChat.length}`,
              object: 'chat.completion.chunk',
              created: 1_700_000_000,
              model: 'chat-only-wire',
              choices: [{ index: 0, delta: { role: 'assistant', content: `Chat reply ${seenChat.length}` }, finish_reason: 'stop' }],
              usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
            });
          })());
          return { response: operationOk({ status: 200, headers: [] }, stream) };
        },
      },
    }, async () => {
      const turn1Input = [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: largeText },
          { type: 'input_image', image_url: largeImageUrl, detail: 'auto' },
        ],
      }];

      for (const model of ['claude-only', 'gemini-only', 'chat-only'] as const) {
        const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
          body: { model, stream: false, store: true, input: turn1Input },
        });
        expect(t1.response.status, t1.bodyText).toBe(200);
        const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;

        getSpy.mockClear();
        const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
          body: { model, stream: false, store: true, previous_response_id: t1Id, input: 'Follow-up' },
        });
        expect(t2.response.status, t2.bodyText).toBe(200);
        // LazyText reaches upstream dispatch with zero FileStore reads.
        expect(getSpy).not.toHaveBeenCalled();
      }
    });

    const anthropicTurn2Blocks = seenAnthropic[1]!.messages[0]!.content as Array<Record<string, unknown>>;
    expect(isLazyText(anthropicTurn2Blocks[0]!.text)).toBe(true);
    expect(anthropicTurn2Blocks[1]).toMatchObject({ type: 'image', source: { type: 'base64', media_type: 'image/png' } });
    expect(isLazyText((anthropicTurn2Blocks[1]!.source as { data: unknown }).data)).toBe(true);

    const geminiTurn2Parts = seenGemini[1]!.contents[0]!.parts!;
    expect(isLazyText(geminiTurn2Parts[0]!.text)).toBe(true);
    expect(geminiTurn2Parts[1]!.inlineData?.mimeType).toBe('image/png');
    expect(isLazyText(geminiTurn2Parts[1]!.inlineData?.data)).toBe(true);

    const chatTurn2Parts = seenChat[1]!.messages[0]!.content as Array<Record<string, unknown>>;
    expect(isLazyText(chatTurn2Parts[0]!.text)).toBe(true);
    expect(isLazyText((chatTurn2Parts[1]!.image_url as { url: unknown }).url)).toBe(true);
  });

  it('delivers exact wire JSON when hydrated LazyText items route cross-protocol through sendHttp to Anthropic, Gemini, and Chat Completions', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_lazy_xproto', key: 'sk-lazy-xproto', serverSecret: '44'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      config: statefulConfig(0),
      model: {
        id: 'claude-xproto',
        upstreamModelId: 'claude-xproto-wire',
        endpoints: { anthropicMessages: {} },
      },
      extraModels: [
        {
          id: 'gemini-xproto',
          upstreamModelId: 'gemini-xproto-wire',
          endpoints: { geminiGenerateContent: {} },
        },
        {
          id: 'gpt-chat-only',
          upstreamModelId: 'gpt-chat-only-wire',
          endpoints: { openaiChatCompletions: {} },
        },
      ],
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const largeText = `Cross-protocol lazy body 中文\n${'segment-content-line\n'.repeat(2_000)}`;
    const imageBytes = new Uint8Array(36 * 1024);
    for (let i = 0; i < imageBytes.length; i++) imageBytes[i] = (i * 23 + 5) & 0xff;
    const imageBase64 = encodeBase64(imageBytes);
    const largeImageUrl = `data:image/png;base64,${imageBase64}`;

    const seenAnthropicBodies: Array<Record<string, unknown>> = [];
    const seenGeminiBodies: Array<Record<string, unknown>> = [];
    const seenChatBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];

    await withMockedFetch(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/messages')) {
        const parsed = await request.json() as Record<string, unknown>;
        seenAnthropicBodies.push(parsed);
        const n = seenAnthropicBodies.length;
        const events = [
          `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: `msg_${n}`, type: 'message', role: 'assistant', model: 'claude-xproto-wire', content: [], stop_reason: null, stop_details: null, container: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 } } })}`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `Anthropic reply ${n}` } })}`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}`,
          `event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { container: null, stop_reason: 'end_turn', stop_details: null, stop_sequence: null }, usage: { output_tokens: 4 } })}`,
          `event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}`,
        ];
        return sseResponse(`${events.join('\n\n')}\n\n`);
      }
      if (url.pathname.includes(':streamGenerateContent')) {
        const parsed = await request.json() as Record<string, unknown>;
        seenGeminiBodies.push(parsed);
        const n = seenGeminiBodies.length;
        return sseResponse(`data: ${JSON.stringify({
          candidates: [{
            index: 0,
            content: { role: 'model', parts: [{ text: `Gemini reply ${n}` }] },
            finishReason: 'STOP',
          }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4, totalTokenCount: 14 },
        })}\n\n`);
      }
      const parsed = await request.json() as { messages: Array<{ role: string; content: unknown }> };
      seenChatBodies.push(parsed);
      const n = seenChatBodies.length;
      const chunk = {
        id: `chatcmpl_${n}`,
        object: 'chat.completion.chunk',
        created: 1_700_000_000,
        model: 'gpt-chat-only-wire',
        choices: [{ index: 0, delta: { role: 'assistant', content: `Chat reply ${n}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
      };
      return sseResponse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    }, async () => {
      const turn1Input = [{
        type: 'message',
        role: 'user',
        content: [
          { type: 'input_text', text: largeText },
          { type: 'input_image', image_url: largeImageUrl, detail: 'auto' },
        ],
      }];
      const getSpy = vi.spyOn(files, 'get');
      const getStreamSpy = vi.spyOn(files, 'getStream');

      for (const model of ['claude-xproto', 'gemini-xproto', 'gpt-chat-only'] as const) {
        const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
          body: { model, stream: false, store: true, input: turn1Input },
        });
        expect(t1.response.status, t1.bodyText).toBe(200);
        const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;

        getSpy.mockClear();
        getStreamSpy.mockClear();
        const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
          body: { model, stream: false, store: true, previous_response_id: t1Id, input: 'Follow-up across protocol' },
        });
        expect(t2.response.status, t2.bodyText).toBe(200);
        // Streamed directly at sendHttp via getStream with zero eager get() unspills.
        expect(getSpy).not.toHaveBeenCalled();
        expect(getStreamSpy).toHaveBeenCalledTimes(2);
      }

      expect(seenAnthropicBodies).toHaveLength(2);
      expect((seenAnthropicBodies[1]!.messages as Array<{ role: string; content: unknown }>)[0]).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: largeText },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: imageBase64 } },
        ],
      });

      expect(seenGeminiBodies).toHaveLength(2);
      expect((seenGeminiBodies[1]!.contents as Array<{ role: string; parts: unknown }>)[0]).toEqual({
        role: 'user',
        parts: [
          { text: largeText },
          { inlineData: { mimeType: 'image/png', data: imageBase64 } },
        ],
      });

      expect(seenChatBodies).toHaveLength(2);
      expect(seenChatBodies[1]!.messages[0]).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: largeText },
          { type: 'image_url', image_url: { url: largeImageUrl, detail: 'auto' } },
        ],
      });
      expect(seenChatBodies[1]!.messages.at(-1)).toEqual({ role: 'user', content: 'Follow-up across protocol' });
    });
  });

  it('panics with HTTP 500 without failing over to Candidate 2 when a spilled LazyText blob fails while streaming', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_lazy_failover', key: 'sk-lazy-failover', serverSecret: '55'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_primary',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://primary.example.test',
        openaiResponsesRetentionSeconds: 0,
      }),
    });
    await seedUpstreamModel(repo, {
      upstreamId: 'up_secondary',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://secondary.example.test',
        openaiResponsesRetentionSeconds: 0,
      }),
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const largeText = `Failover body-source guard 中文\n${'failover-line-payload\n'.repeat(2_000)}`;
    const calledHosts: string[] = [];

    await withMockedFetch(async request => {
      const host = new URL(request.url).hostname;
      calledHosts.push(host);
      try {
        await request.text();
      } catch (cause) {
        throw new TypeError('fetch failed', { cause });
      }
      return sseFor({
        responseId: `resp_${calledHosts.length}`,
        output: [textMessage(`msg_${calledHosts.length}`, 'Saved turn 1')],
      });
    }, async () => {
      // Turn 1: spill largeText into FileStore via Candidate 1.
      const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          input: largeText,
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(calledHosts).toEqual(['primary.example.test']);

      // Remove spilled blob from FileStore so streaming Turn 2 triggers HttpBodySourceError.
      const blobRow = await db.prepare('SELECT file_key FROM responses_item_blobs LIMIT 1').first<{ file_key: string }>();
      expect(blobRow?.file_key).toBeTruthy();
      await files.deleteKeys([blobRow!.file_key]);

      // Undici-wrapped `TypeError('fetch failed', { cause: HttpBodySourceError })` panics 500 without calling Candidate 2.
      calledHosts.length = 0;
      const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          previous_response_id: t1Id,
          input: 'Turn 2 missing blob undici',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(500);
      expect(t2.bodyText).toContain('External lazy-text blob missing');
      expect(calledHosts).toEqual(['primary.example.test']);
    });
  });

  it('keeps history-sensitive shapers and shims consistent on previous_response_id with zero blob reads, and replays full history on cross-turn tool-name collision', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_hist_shims', key: 'sk-hist-shims', serverSecret: '66'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      config: statefulConfig(3600),
      model: {
        options: {
          ...makeTestUpstreamModel().options,
          emptyToolsToolChoiceNone: true,
          openaiResponsesCustomTools: 'shim',
          openaiResponsesCollaboration: 'shim',
          openaiResponsesNullUnresolvedFunctionCallNamespace: true,
          inlineSystem: 'rewrite-all',
        },
      },
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const largeText = `History shim large payload 中文\n${'shim-blob-line\n'.repeat(2_500)}`;
    const imageBytes = new Uint8Array(36 * 1024);
    for (let i = 0; i < imageBytes.length; i++) imageBytes[i] = (i * 29 + 11) & 0xff;
    const largeImageUrl = `data:image/png;base64,${encodeBase64(imageBytes)}`;

    const wireBodies: Record<string, unknown>[] = [];
    await withMockedFetch(async request => {
      const parsed = await request.json() as Record<string, unknown>;
      wireBodies.push(parsed);
      const n = wireBodies.length;
      const prev = typeof parsed.previous_response_id === 'string' ? parsed.previous_response_id : undefined;
      if (n === 2) {
        return sseFor({
          responseId: 'resp_hist_2',
          ...(prev !== undefined ? { previousResponseId: prev } : {}),
          output: [
            {
              type: 'function_call',
              id: 'fc_patch_2',
              call_id: 'call_patch_2',
              name: 'apply_patch',
              arguments: JSON.stringify({ input: '*** Begin Patch\n' }),
              status: 'completed',
            },
            {
              type: 'function_call',
              id: 'fc_collab_2',
              call_id: 'call_collab_2',
              name: 'spawn_agent',
              namespace: 'collaboration-optimize',
              arguments: JSON.stringify({ message: 'hi' }),
              status: 'completed',
            },
          ],
        });
      }
      return sseFor({
        responseId: `resp_hist_${n}`,
        ...(prev !== undefined ? { previousResponseId: prev } : {}),
        output: [textMessage(`msg_hist_${n}`, `History reply ${n}`)],
      });
    }, async () => {
      const getSpy = vi.spyOn(files, 'get');
      const getStreamSpy = vi.spyOn(files, 'getStream');

      // Turn 1: spill large text + image alongside additional_tools carrying custom, collaboration, and ordinary namespace tools.
      const t1 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          tools: [],
          input: [
            {
              type: 'message',
              role: 'user',
              content: [
                { type: 'input_text', text: largeText },
                { type: 'input_image', image_url: largeImageUrl, detail: 'auto' },
              ],
            },
            {
              type: 'additional_tools',
              tools: [
                { type: 'custom', name: 'apply_patch', description: 'Apply a patch' },
                {
                  type: 'namespace',
                  name: 'collaboration',
                  description: 'Collaboration tools',
                  tools: [{
                    type: 'function',
                    name: 'spawn_agent',
                    description: 'Spawn agent',
                    parameters: { type: 'object', properties: { message: { type: 'string' } } },
                  }],
                },
                {
                  type: 'namespace',
                  name: 'mcp_tools',
                  description: 'MCP tools',
                  tools: [{
                    type: 'function',
                    name: 'search_docs',
                    description: 'Search docs',
                    parameters: { type: 'object', properties: {} },
                  }],
                },
              ],
            },
          ],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(wireBodies[0]!.tool_choice).not.toBe('none');

      // Turn 2: continuation sees full expanded skeleton history without reading any spilled blobs,
      // while still hitting the cached post-shaping upstream prefix and sending only Turn 2's suffix.
      getSpy.mockClear();
      getStreamSpy.mockClear();
      const t2 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          tools: [],
          input: [
            { type: 'message', role: 'system', content: 'Mid-turn system instruction' },
            { type: 'function_call', call_id: 'call_bare_1', name: 'search_docs', arguments: '{}' },
            { type: 'function_call_output', call_id: 'call_bare_1', output: 'docs result' },
            { type: 'message', role: 'user', content: 'Use patch and collaboration' },
          ],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(getSpy).not.toHaveBeenCalled();
      expect(getStreamSpy).not.toHaveBeenCalled();

      const wire2 = wireBodies[1]!;
      expect(wire2.previous_response_id).toBe('resp_hist_1');
      expect(wire2.tool_choice).not.toBe('none');
      const wire2Input = wire2.input as Array<Record<string, unknown>>;
      expect(wire2Input).toHaveLength(4);
      expect(wire2Input[0]).toMatchObject({ type: 'message', role: 'user' });
      expect(wire2Input[1]).toMatchObject({ type: 'function_call', name: 'search_docs', namespace: null });

      const t2Parsed = JSON.parse(t2.bodyText) as { id: string; output: Array<Record<string, unknown>> };
      expect(t2Parsed.output.filter(item => item.type !== 'reasoning')).toEqual([
        expect.objectContaining({
          type: 'custom_tool_call',
          name: 'apply_patch',
          input: '*** Begin Patch\n',
        }),
        expect.objectContaining({
          type: 'function_call',
          name: 'spawn_agent',
          namespace: 'collaboration',
        }),
      ]);

      // Turn 3: introducing a top-level function tool named `apply_patch` collides with Turn 1's custom tool,
      // shifting its lowered wire name to `apply_patch_2` across history so the post-shaping prefix cleanly misses
      // and replays the consistent full history with streamed (never get()) spilled blobs.
      getSpy.mockClear();
      getStreamSpy.mockClear();
      const t3 = await invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t2Parsed.id,
          tools: [{
            type: 'function',
            name: 'apply_patch',
            description: 'Function tool colliding with earlier custom tool',
            parameters: { type: 'object', properties: {} },
          }],
          input: [
            { type: 'custom_tool_call_output', call_id: 'call_patch_2', output: 'patched' },
            { type: 'function_call_output', call_id: 'call_collab_2', output: 'spawned' },
          ],
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(getSpy).not.toHaveBeenCalled();
      expect(getStreamSpy).toHaveBeenCalledTimes(2);

      const wire3 = wireBodies[2]!;
      expect(wire3.previous_response_id).toBeUndefined();
      const wire3Input = wire3.input as Array<Record<string, unknown>>;
      const loweredAddTools = wire3Input.find(item => item.type === 'additional_tools') as
        | { tools: Array<Record<string, unknown>> }
        | undefined;
      expect(loweredAddTools?.tools[0]).toMatchObject({ type: 'function', name: 'apply_patch_2' });
      const loweredPatchCall = wire3Input.find(item => item.call_id === 'call_patch_2');
      expect(loweredPatchCall).toMatchObject({ type: 'function_call', name: 'apply_patch_2' });
    });
  });
});
