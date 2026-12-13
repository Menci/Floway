import { afterEach, describe, expect, it, vi } from 'vitest';

import { invokeHttpEntry, seedUpstreamModel } from './fixtures.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCustomUpstreamConfig,
} from '../../common/test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { encodeBase64 } from '@floway-dev/protocols/common';
import type { OpenAIResponsesOutputItemEx } from '@floway-dev/protocols/openai-responses';
import { jsonResponse, MemoryFileStore, sseResponse, withMockedFetch } from '@floway-dev/test-utils';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_ZERO = Date.UTC(2026, 3, 1);
const atDay = (day: number, offsetMs = 0): number => DAY_ZERO + day * DAY_MS + offsetMs;

// Minimal valid 1x1 PNG header padded past the 32 KiB spill threshold with a
// benign trailing chunk payload so image_generation edit validation accepts it.
const makeLargePngDataUrl = (seed: number): string => {
  const basePng = Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
    0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41,
    0x54, 0x08, 0xd7, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
    0x00, 0x03, 0x01, 0x01, 0x00, 0x18, 0xdd, 0x8d,
    0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
    0x44, 0xae, 0x42, 0x60, 0x82,
  ]);
  const bytes = new Uint8Array(36 * 1024);
  bytes.set(basePng, 0);
  for (let i = basePng.length; i < bytes.length; i++) bytes[i] = (i * 31 + seed) & 0xff;
  return `data:image/png;base64,${encodeBase64(bytes)}`;
};

const sseFor = (options: {
  readonly responseId: string;
  readonly model?: string;
  readonly output: readonly OpenAIResponsesOutputItemEx[];
  readonly previousResponseId?: string;
}): Response => {
  const baseResponse = {
    id: options.responseId,
    object: 'response',
    model: options.model ?? 'gpt-test-wire',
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

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

const runResponses = (
  env: Parameters<typeof invokeHttpEntry>[1],
  options: Parameters<typeof invokeHttpEntry>[2],
) => invokeHttpEntry(getCompiledDataPlane().httpRoutes.openaiResponses, env, options);

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('OpenAI Responses direct upstream-link stateful chaining', () => {
  it('skips historical DB reads, blob reads, prefix lookups, and same-day UPDATEs, refreshes cross-day TTLs by ID, and preserves complete history on failover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(atDay(1, 1000));

    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_happy', key: 'sk-link-happy', serverSecret: '11'.repeat(32) });
    const retentionSeconds = 7 * 86400;
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: retentionSeconds });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_stateful',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://stateful.example.test',
        openaiResponsesRetentionSeconds: 30 * 86400,
      }),
    });
    await seedUpstreamModel(repo, {
      upstreamId: 'up_stateless_backup',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://backup.example.test',
        openaiResponsesRetentionSeconds: 0,
      }),
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: retentionSeconds } }),
      },
      repo,
      fileStore: files,
    });

    const largeImageUrl = makeLargePngDataUrl(11);
    const seenRequests: Array<{ readonly host: string; readonly body: Record<string, unknown> }> = [];
    let failPrimary = false;

    const lookupManySpy = vi.spyOn(repo.openaiResponsesItems, 'lookupMany');
    const verifyItemsSpy = vi.spyOn(repo.openaiResponsesItems, 'verifyItemsExist');
    const refreshByIdsSpy = vi.spyOn(repo.openaiResponsesItems, 'refreshManyByIds');
    const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');
    const fileGetSpy = vi.spyOn(files, 'get');
    const fileGetStreamSpy = vi.spyOn(files, 'getStream');

    await withMockedFetch(async request => {
      const host = new URL(request.url).hostname;
      const body = await request.json() as Record<string, unknown>;
      seenRequests.push({ host, body });
      if (host === 'stateful.example.test' && failPrimary) {
        return jsonResponse({ error: { message: 'temporary outage', type: 'server_error' } }, 503);
      }
      const n = seenRequests.length;
      return sseFor({
        responseId: `resp_up_${n}`,
        output: [textMessage(`msg_up_${n}`, `Reply ${n}`)],
        ...(typeof body.previous_response_id === 'string' ? { previousResponseId: body.previous_response_id } : {}),
      });
    }, async () => {
      // Turn 1 (Day 1): large spilled PNG stored in responses_item_blobs + upstream link recorded.
      const t1 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          input: [{
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_image', image_url: largeImageUrl },
              { type: 'input_text', text: 'Analyze this PNG' },
            ],
          }],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Body = JSON.parse(t1.bodyText) as { id: string; previous_response_id: string | null };
      expect(t1Body.id).not.toBe('resp_up_1');
      expect(t1Body.previous_response_id).toBeNull();
      expect(seenRequests[0]!.host).toBe('stateful.example.test');
      expect(seenRequests[0]!.body.previous_response_id).toBeUndefined();

      const t1Link = await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Body.id, Date.now());
      expect(t1Link).not.toBeNull();
      expect(t1Link!.upstreamId).toBe('up_stateful');
      expect(t1Link!.upstreamResponseId).toBe('resp_up_1');

      const t1Snapshot = await repo.openaiResponsesSnapshots.lookup(apiKey.id, t1Body.id, 0);
      expect(t1Snapshot).not.toBeNull();
      const t1ItemIds = new Set(t1Snapshot!.itemIds);

      // Turn 2a (same UTC day): read-only item verification, 0 UPDATEs, 0 historical DB reads, 0 blob reads, 0 prefix lookups.
      vi.setSystemTime(atDay(1, 10 * 60 * 1000));
      lookupManySpy.mockClear();
      verifyItemsSpy.mockClear();
      refreshByIdsSpy.mockClear();
      lookupPrefixSpy.mockClear();
      fileGetSpy.mockClear();
      fileGetStreamSpy.mockClear();

      const t2SameDay = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Body.id,
          input: 'Same-day direct-link follow-up',
        },
      });
      expect(t2SameDay.response.status, t2SameDay.bodyText).toBe(200);
      expect(verifyItemsSpy).toHaveBeenCalledTimes(1);
      expect(refreshByIdsSpy).toHaveBeenCalledTimes(0);
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(0);
      expect(fileGetSpy).toHaveBeenCalledTimes(0);
      expect(fileGetStreamSpy).toHaveBeenCalledTimes(0);
      expect(seenRequests[1]!.body.previous_response_id).toBe('resp_up_1');

      // Turn 2b (Day 3, cross-day): pins historical TTLs by ID at ingress without loading payloads/blobs.
      vi.setSystemTime(atDay(3, 5000));
      lookupManySpy.mockClear();
      verifyItemsSpy.mockClear();
      refreshByIdsSpy.mockClear();
      lookupPrefixSpy.mockClear();
      fileGetSpy.mockClear();
      fileGetStreamSpy.mockClear();

      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Body.id,
          input: 'Cross-day direct-link follow-up',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      const t2Body = JSON.parse(t2.bodyText) as { id: string; previous_response_id: string | null };
      expect(t2Body.id).not.toBe('resp_up_3');
      expect(t2Body.id).not.toBe(t1Body.id);
      expect(t2Body.previous_response_id).toBe(t1Body.id);

      // Verify zero historical reads and zero prefix hashing on Turn 2b.
      // Note: insertMany for NEW Turn 2b items calls lookupMany only for those new IDs, never Turn 1 IDs.
      for (const [, queriedIds] of lookupManySpy.mock.calls) {
        for (const id of queriedIds) {
          expect(t1ItemIds.has(id)).toBe(false);
        }
      }
      expect(refreshByIdsSpy).toHaveBeenCalledTimes(1);
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(0);
      expect(fileGetSpy).toHaveBeenCalledTimes(0);
      expect(fileGetStreamSpy).toHaveBeenCalledTimes(0);

      expect(seenRequests[2]!.host).toBe('stateful.example.test');
      expect(seenRequests[2]!.body.previous_response_id).toBe('resp_up_1');
      expect(seenRequests[2]!.body.input).toEqual([{ type: 'message', role: 'user', content: 'Cross-day direct-link follow-up' }]);

      // Verify Turn 1 historical items had refreshed_at bumped to Day 3 in SQL without reading payloads.
      const refreshedRows = await db
        .prepare('SELECT id, refreshed_at FROM responses_items WHERE api_key_id = ?')
        .bind(apiKey.id)
        .all<{ id: string; refreshed_at: number }>();
      for (const row of refreshedRows.results) {
        if (t1ItemIds.has(row.id)) {
          expect(row.refreshed_at).toBe(atDay(3));
        }
      }

      const t2Link = await repo.responsesUpstreamLinks.lookup(apiKey.id, t2Body.id, Date.now());
      expect(t2Link).not.toBeNull();
      expect(t2Link!.upstreamResponseId).toBe('resp_up_3');

      // Turn 3 (Day 9): Day 1 would have expired under 7-day retention if Turn 2b hadn't refreshed historical IDs.
      // Candidate 1 fails 503 -> failover expands complete 3-turn history cleanly for Candidate 2.
      vi.setSystemTime(atDay(9, 1000));
      failPrimary = true;
      fileGetSpy.mockClear();
      fileGetStreamSpy.mockClear();

      const t3 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t2Body.id,
          input: 'Turn 3 failover question',
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(seenRequests).toHaveLength(5);
      // Attempt 1 hit primary with direct-link suffix -> 503.
      expect(seenRequests[3]!.host).toBe('stateful.example.test');
      expect(seenRequests[3]!.body.previous_response_id).toBe('resp_up_3');
      // Attempt 2 failed over to stateless backup -> expanded complete 3-turn history and streamed spilled PNG via getStream.
      expect(seenRequests[4]!.host).toBe('backup.example.test');
      expect(seenRequests[4]!.body.previous_response_id).toBeUndefined();
      expect(fileGetSpy).toHaveBeenCalledTimes(0);
      expect(fileGetStreamSpy).toHaveBeenCalledTimes(1);

      const failoverInput = seenRequests[4]!.body.input as Array<{ type: string; role?: string; content?: unknown }>;
      // Synthetic affinity reasoning carriers must be stripped during on-demand expansion.
      expect(failoverInput.some(item => item.type === 'reasoning')).toBe(false);
      expect(failoverInput).toHaveLength(5);
      expect(failoverInput[0]!.content).toEqual([
        { type: 'input_image', image_url: largeImageUrl },
        { type: 'input_text', text: 'Analyze this PNG' },
      ]);
      expect(failoverInput[2]).toEqual({ type: 'message', role: 'user', content: 'Cross-day direct-link follow-up' });
      expect(failoverInput[4]).toEqual({ type: 'message', role: 'user', content: 'Turn 3 failover question' });
    });
  });

  it('pre-stream direct-link rejection deletes stale link, expands full history through shims, falls through prefix-matched -> stateless replay, and records both attempts in dump', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({
      id: 'key_link_reject',
      key: 'sk-link-reject',
      serverSecret: '22'.repeat(32),
      dumpRetentionSeconds: 3600,
    });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_shimmed',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://shimmed.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: {
        options: stubUpstreamOptions({
          openaiResponsesAgentMessages: 'shim',
          openaiResponsesCollaboration: 'shim',
        }),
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

    const collaborationTools = [{
      type: 'namespace',
      name: 'collaboration',
      description: 'Agent collaboration',
      tools: [{
        type: 'function',
        name: 'send_message',
        description: 'Send message',
        parameters: { type: 'object', properties: { message: { type: 'string' } } },
      }],
    }];

    const wireBodies: Record<string, unknown>[] = [];
    const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');

    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      wireBodies.push(body);
      const n = wireBodies.length;
      if (n === 2) {
        return jsonResponse({
          error: {
            message: "Previous response with id 'resp_up_1' not found.",
            type: 'invalid_request_error',
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          },
        }, 400);
      }
      return sseFor({
        responseId: `resp_up_${n}`,
        output: [textMessage(`msg_up_${n}`, `Reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          tools: collaborationTools,
          input: [{
            type: 'agent_message',
            author: 'planner',
            recipient: 'worker',
            content: [{ type: 'input_text', text: 'Turn 1 agent task' }],
          }],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

      lookupPrefixSpy.mockClear();
      const envT2 = makeEnv();
      const t2 = await runResponses(envT2, {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          tools: collaborationTools,
          input: [{
            type: 'agent_message',
            author: 'planner',
            recipient: 'worker',
            content: [{ type: 'input_text', text: 'Turn 2 agent follow-up' }],
          }],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(wireBodies).toHaveLength(3);

      // Attempt 1 (direct upstream link): shimmed suffix + previous_response_id: resp_up_1 -> 400.
      expect(wireBodies[1]!.previous_response_id).toBe('resp_up_1');
      expect((wireBodies[1]!.tools as Array<{ name: string }>)[0]!.name).toBe('collaboration-optimize');
      expect(wireBodies[1]!.input).toHaveLength(1);
      expect((wireBodies[1]!.input as Array<{ type: string }>)[0]!.type).toBe('message');

      // Prefix-matched session lookup ran naturally and missed after dead resp_up_1 was invalidated.
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(1);

      // Attempt 2 (stateless replay): BOTH Turn 1 and Turn 2 agent_messages lowered once, collaboration rewritten.
      expect(wireBodies[2]!.previous_response_id).toBeUndefined();
      expect((wireBodies[2]!.tools as Array<{ name: string }>)[0]!.name).toBe('collaboration-optimize');
      const retryInput = wireBodies[2]!.input as Array<{ type: string; role?: string; content?: unknown }>;
      expect(retryInput).toHaveLength(3);
      expect(retryInput.every(item => item.type === 'message')).toBe(true);
      expect(JSON.stringify(retryInput[0])).toContain('Turn 1 agent task');
      expect(JSON.stringify(retryInput[2])).toContain('Turn 2 agent follow-up');

      // Stale Turn 1 upstream link was deleted; new Turn 2 upstream link points to resp_up_3.
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();
      const t2Id = (JSON.parse(t2.bodyText) as { id: string }).id;
      expect((await repo.responsesUpstreamLinks.lookup(apiKey.id, t2Id, Date.now()))?.upstreamResponseId).toBe('resp_up_3');

      // Dump records BOTH attempts cleanly with overall 200 success.
      expect(envT2.dumpStubs.stored).toHaveLength(1);
      const dumped = envT2.dumpStubs.stored[0]!.record;
      expect(dumped.meta.status).toBe(200);
      expect(dumped.meta.error).toBeNull();
      expect(dumped.capture?.exchanges).toHaveLength(2);
      expect(dumped.capture?.exchanges?.[0]?.response?.status).toBe(400);
      expect(dumped.capture?.exchanges?.[1]?.response?.status).toBe(200);
    });
  });

  it('upstream link prioritizes its owning upstream deterministically ahead of random load balancing', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_affinity', key: 'sk-link-affinity', serverSecret: '33'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, {
      openaiResponsesRetentionSeconds: 86400,
      randomizeUpstreams: true,
    });

    // Seed upstream-b first to generate Turn 1 there, then add upstream-a ahead of it.
    await seedUpstreamModel(repo, {
      upstreamId: 'upstream-b',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://upstream-b.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({
          key: { openaiResponsesRetentionSeconds: 86400, randomizeUpstreams: true },
        }),
      },
      repo,
      fileStore: files,
    });

    const hosts: string[] = [];
    await withMockedFetch(async request => {
      const host = new URL(request.url).hostname;
      hosts.push(host);
      return sseFor({
        responseId: `resp_aff_${hosts.length}`,
        output: [textMessage(`msg_aff_${hosts.length}`, `From ${host}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Anchor on upstream-b' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(hosts).toEqual(['upstream-b.example.test']);

      // Add upstream-a as a competing candidate and exercise both ends of Math.random.
      await seedUpstreamModel(repo, {
        upstreamId: 'upstream-a',
        config: makeTestCustomUpstreamConfig({
          baseUrl: 'https://upstream-a.example.test',
          openaiResponsesRetentionSeconds: 3600,
        }),
      });

      const randomValues = [0.0, 0.99, 0.01, 0.95, 0.5, 0.1];
      let randomIndex = 0;
      vi.spyOn(Math, 'random').mockImplementation(() => randomValues[randomIndex++ % randomValues.length]!);

      hosts.length = 0;
      for (let i = 0; i < 6; i++) {
        const res = await runResponses(makeEnv(), {
          body: {
            model: 'gpt-test',
            stream: false,
            store: false,
            previous_response_id: t1Id,
            input: `Follow-up ${i}`,
          },
        });
        expect(res.response.status, res.bodyText).toBe(200);
      }
      expect(hosts).toEqual(Array(6).fill('upstream-b.example.test'));
    });
  });

  it('skips direct linking and expands full history when upstreamSessionKey or upstreamModelId changes, and honors store:false on Turn 2', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_mismatch', key: 'sk-link-mismatch', serverSecret: '44'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    const { upstream, model } = await seedUpstreamModel(repo, {
      upstreamId: 'up_mutable',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://mutable.example.test',
        apiKey: 'secret-v1',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: {
        id: 'gpt-test',
        upstreamModelId: 'gpt-wire-v1',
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

    const wireBodies: Record<string, unknown>[] = [];
    const lookupManySpy = vi.spyOn(repo.openaiResponsesItems, 'lookupMany');
    const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');

    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      wireBodies.push(body);
      const n = wireBodies.length;
      return sseFor({
        responseId: `resp_mut_${n}`,
        model: String(body.model ?? 'gpt-wire-v1'),
        output: [textMessage(`msg_mut_${n}`, `Reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Initial prompt' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;

      // Turn 2 with store:false still hits the direct upstream link (0 historical reads, 0 prefix lookups) without persisting Turn 2 snapshot or link.
      lookupManySpy.mockClear();
      lookupPrefixSpy.mockClear();
      const t2NoStore = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          previous_response_id: t1Id,
          input: 'Ephemeral follow-up',
        },
      });
      expect(t2NoStore.response.status, t2NoStore.bodyText).toBe(200);
      const t2NoStoreBody = JSON.parse(t2NoStore.bodyText) as { id: string; store: boolean };
      expect(t2NoStoreBody.store).toBe(false);
      expect(lookupManySpy).toHaveBeenCalledTimes(0);
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(0);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_mut_1');
      expect(wireBodies[1]!.store).toBe(false);
      expect(await repo.openaiResponsesSnapshots.lookup(apiKey.id, t2NoStoreBody.id, 0)).toBeNull();
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t2NoStoreBody.id, Date.now())).toBeNull();
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

      // Rotate upstream apiKey (changes upstreamSessionKey) -> skips direct link and expands full history.
      const storedUp = (await repo.upstreams.getById(upstream.id))!;
      await repo.upstreams.replace({
        previous: storedUp,
        upstream: {
          ...storedUp,
          config: makeTestCustomUpstreamConfig({
            baseUrl: 'https://mutable.example.test',
            apiKey: 'secret-v2',
            openaiResponsesRetentionSeconds: 3600,
          }),
        },
      });
      const t3ScopeMismatch = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          previous_response_id: t1Id,
          input: 'After apiKey rotation',
        },
      });
      expect(t3ScopeMismatch.response.status, t3ScopeMismatch.bodyText).toBe(200);
      expect(wireBodies[2]!.previous_response_id).toBeUndefined();
      expect(wireBodies[2]!.input).toHaveLength(3);

      // Restore apiKey, change upstreamModelId -> skips direct link and expands full history.
      const storedUp2 = (await repo.upstreams.getById(upstream.id))!;
      await repo.upstreams.replace({
        previous: storedUp2,
        upstream: {
          ...storedUp2,
          config: makeTestCustomUpstreamConfig({
            baseUrl: 'https://mutable.example.test',
            apiKey: 'secret-v1',
            openaiResponsesRetentionSeconds: 3600,
          }),
        },
        modelsWrite: {
          models: [{ model: { ...model, upstreamModelId: 'gpt-wire-v2' }, source: 'auto' }],
          cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
        },
      });
      const t4ModelMismatch = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: false,
          previous_response_id: t1Id,
          input: 'After upstreamModelId change',
        },
      });
      expect(t4ModelMismatch.response.status, t4ModelMismatch.bodyText).toBe(200);
      expect(wireBodies[3]!.model).toBe('gpt-wire-v2');
      expect(wireBodies[3]!.previous_response_id).toBeUndefined();
      expect(wireBodies[3]!.input).toHaveLength(3);
    });
  });

  it('expands deferred history on demand for cross-protocol translation and hosted image_generation edits', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_expand', key: 'sk-link-expand', serverSecret: '55'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_responses',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://responses.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: {
        id: 'gpt-multi',
        upstreamModelId: 'gpt-multi-wire',
        endpoints: { openaiResponses: {} },
        options: stubUpstreamOptions({
          openaiResponsesImageGeneration: 'shim',
        }),
      },
      extraModels: [{
        id: 'gpt-image-2',
        upstreamModelId: 'gpt-image-2',
        kind: 'image',
        endpoints: { openaiImagesEdits: {}, openaiImagesGenerations: {} },
      }],
    });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_chat_only',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://chatonly.example.test',
        openaiResponsesRetentionSeconds: 0,
      }),
      model: {
        id: 'gpt-chat-target',
        upstreamModelId: 'gpt-chat-target-wire',
        endpoints: { openaiChatCompletions: {} },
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

    const largeImageUrl = makeLargePngDataUrl(77);
    const largeText = `Historical text for translation\n${'cross-protocol-history-line\n'.repeat(2_000)}`;
    const seenChatBodies: Array<{ messages: Array<{ role: string; content: unknown }> }> = [];
    const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');
    let imageEditCalls = 0;
    let imageEditUploadedBytes = 0;
    let responsesCalls = 0;

    await withMockedFetch(async request => {
      const url = new URL(request.url);
      if (url.pathname.endsWith('/chat/completions')) {
        const parsed = await request.json() as { messages: Array<{ role: string; content: unknown }> };
        seenChatBodies.push(parsed);
        const chunk = {
          id: 'chatcmpl_xproto',
          object: 'chat.completion.chunk',
          created: 1_700_000_000,
          model: 'gpt-chat-target-wire',
          choices: [{ index: 0, delta: { role: 'assistant', content: 'Chat translated answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 },
        };
        return sseResponse(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
      }
      if (url.pathname.endsWith('/images/edits')) {
        imageEditCalls += 1;
        const form = await request.formData();
        const uploaded = form.get('image[]') ?? form.get('image');
        if (uploaded instanceof Blob) {
          imageEditUploadedBytes = uploaded.size;
        }
        return jsonResponse({ created: 1_700_000_000, data: [{ b64_json: TINY_PNG_B64 }] });
      }
      const parsed = await request.json() as Record<string, unknown>;
      responsesCalls += 1;
      if (responsesCalls === 2) {
        // Hosted image_generation Turn 2 sub-turn 1: deferred history expanded ahead of
        // run-hosted-tools while prefix-matched session still chains naturally against Turn 1's prefix.
        expect(parsed.previous_response_id).toBe('resp_exp_1');
        return sseFor({
          responseId: 'resp_img_sub1',
          output: [{
            type: 'function_call',
            id: 'fc_img_1',
            call_id: 'call_img_1',
            name: 'image_generation',
            arguments: JSON.stringify({ prompt: 'Make the sky purple' }),
            status: 'completed',
          }],
        });
      }
      return sseFor({
        responseId: `resp_exp_${responsesCalls}`,
        output: [textMessage(`msg_exp_${responsesCalls}`, `Responses reply ${responsesCalls}`)],
      });
    }, async () => {
      // Turn 1: store large PNG + large text on stateful Responses upstream -> creates upstream link.
      const t1 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-multi',
          stream: false,
          store: true,
          input: [{
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_image', image_url: largeImageUrl },
              { type: 'input_text', text: largeText },
            ],
          }],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

      // Turn 2a (hosted image_generation edit): bypasses direct linking (prefix lookup runs),
      // expands deferred history on demand, locates Turn 1's spilled 36 KiB PNG, and
      // uploads it to /images/edits cleanly.
      lookupPrefixSpy.mockClear();
      const t2ImageEdit = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-multi',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          tools: [{ type: 'image_generation', action: 'edit' }],
          input: 'Edit the previous image to have a purple sky',
        },
      });
      expect(t2ImageEdit.response.status, t2ImageEdit.bodyText).toBe(200);
      expect(lookupPrefixSpy).toHaveBeenCalled();
      expect(imageEditCalls).toBe(1);
      expect(imageEditUploadedBytes).toBe(36 * 1024);
      const t2ImageEditBody = JSON.parse(t2ImageEdit.bodyText) as { id: string; output: Array<{ type: string }> };
      expect(t2ImageEditBody.output.some(item => item.type === 'image_generation_call')).toBe(true);
      // Hosted-tool rewritten turn does not record an upstream link.
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t2ImageEditBody.id, Date.now())).toBeNull();

      // Turn 2b (cross-protocol target): route previous_response_id: t1Id to Chat Completions-only model.
      // Must expand deferred history, unspill LazyText, and translate full history.
      const t2CrossProto = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-chat-target',
          stream: false,
          store: false,
          previous_response_id: t1Id,
          input: 'Summarize our conversation',
        },
      });
      expect(t2CrossProto.response.status, t2CrossProto.bodyText).toBe(200);
      expect(seenChatBodies).toHaveLength(1);
      const firstChatContent = seenChatBodies[0]!.messages[0]!.content as Array<{ type: string; text?: string }>;
      expect(firstChatContent[1]!.text).toBe(largeText);
      expect(seenChatBodies[0]!.messages.at(-1)).toEqual({ role: 'user', content: 'Summarize our conversation' });
    });
  });

  it('direct-link pre-stream rejection naturally hits a surviving prefix-matched session without falling back to stateless replay', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_to_prefix', key: 'sk-link-to-prefix', serverSecret: '66'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_link_to_prefix',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://link-to-prefix.example.test',
        openaiResponsesRetentionSeconds: 3600,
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

    const wireBodies: Record<string, unknown>[] = [];
    const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');

    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      wireBodies.push(body);
      const n = wireBodies.length;
      if (body.previous_response_id === 'resp_stale_link_only') {
        return jsonResponse({
          error: {
            message: "Previous response with id 'resp_stale_link_only' not found.",
            type: 'invalid_request_error',
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          },
        }, 400);
      }
      return sseFor({
        responseId: `resp_lp_${n}`,
        output: [textMessage(`msg_lp_${n}`, `Reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Shared prefix turn 1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;

      // Simulate a stale direct upstream link pointing to an expired upstream response while
      // Turn 1's valid prefix (`resp_lp_1`) still survives in upstream_responses_state.
      const existingLink = (await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now()))!;
      await repo.responsesUpstreamLinks.upsert({
        ...existingLink,
        upstreamResponseId: 'resp_stale_link_only',
      });

      lookupPrefixSpy.mockClear();
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          input: 'Turn 2 after stale direct link',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(wireBodies).toHaveLength(3);
      // Attempt 1 (direct link): sent stale upstream response id -> 400.
      expect(wireBodies[1]!.previous_response_id).toBe('resp_stale_link_only');
      expect(wireBodies[1]!.input).toHaveLength(1);
      // Attempt 2 (prefix-matched natural hit): matched surviving resp_lp_1 prefix and sent only suffix.
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(1);
      expect(wireBodies[2]!.previous_response_id).toBe('resp_lp_1');
      expect(wireBodies[2]!.input).toEqual([
        { type: 'message', role: 'user', content: 'Turn 2 after stale direct link' },
      ]);
      // Stale link was deleted and Turn 2 wrote a fresh upstream link to resp_lp_3.
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();
      const t2Id = (JSON.parse(t2.bodyText) as { id: string }).id;
      expect((await repo.responsesUpstreamLinks.lookup(apiKey.id, t2Id, Date.now()))?.upstreamResponseId).toBe('resp_lp_3');
    });
  });

  it('HTTP SSE streaming (stream: true) commits snapshot and upstream link and chains Turn 3', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_sse', key: 'sk-link-sse', serverSecret: '71'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_sse',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://sse.example.test',
        openaiResponsesRetentionSeconds: 3600,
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

    const parseCompletedFromSse = (bodyText: string): { id: string; previous_response_id: string | null } => {
      for (const block of bodyText.split('\n\n')) {
        const dataLine = block.split('\n').find(line => line.startsWith('data: '));
        if (dataLine === undefined || dataLine === 'data: [DONE]') continue;
        const parsed = JSON.parse(dataLine.slice(6)) as { type?: string; response?: { id: string; previous_response_id: string | null } };
        if (parsed.type === 'response.completed' && parsed.response !== undefined) return parsed.response;
      }
      throw new Error(`No response.completed event found in SSE stream:\n${bodyText}`);
    };

    const wireBodies: Record<string, unknown>[] = [];
    const lookupManySpy = vi.spyOn(repo.openaiResponsesItems, 'lookupMany');
    const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');

    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      wireBodies.push(body);
      const n = wireBodies.length;
      return sseFor({
        responseId: `resp_sse_up_${n}`,
        output: [textMessage(`msg_sse_${n}`, `Streamed reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: true, store: true, input: 'Stream turn 1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Done = parseCompletedFromSse(t1.bodyText);
      expect(t1Done.id).not.toBe('resp_sse_up_1');
      expect((await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Done.id, Date.now()))?.upstreamResponseId).toBe('resp_sse_up_1');

      lookupManySpy.mockClear();
      lookupPrefixSpy.mockClear();
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: true,
          store: true,
          previous_response_id: t1Done.id,
          input: 'Stream turn 2',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      const t2Done = parseCompletedFromSse(t2.bodyText);
      expect(t2Done.id).not.toBe('resp_sse_up_2');
      expect(t2Done.previous_response_id).toBe(t1Done.id);
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(0);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_sse_up_1');
      expect(wireBodies[1]!.input).toEqual([{ type: 'message', role: 'user', content: 'Stream turn 2' }]);
      expect(await repo.openaiResponsesSnapshots.lookup(apiKey.id, t2Done.id, 0)).not.toBeNull();
      expect((await repo.responsesUpstreamLinks.lookup(apiKey.id, t2Done.id, Date.now()))?.upstreamResponseId).toBe('resp_sse_up_2');

      const t3 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: true,
          store: true,
          previous_response_id: t2Done.id,
          input: 'Stream turn 3',
        },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(wireBodies[2]!.previous_response_id).toBe('resp_sse_up_2');
      expect(wireBodies[2]!.input).toEqual([{ type: 'message', role: 'user', content: 'Stream turn 3' }]);
    });
  });

  it('reuses cached expansion across multi-candidate failover after direct-link rejection and strips incompatible affinity blobs', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_multi_failover', key: 'sk-link-mf', serverSecret: '72'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_cand1',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://cand1.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
    });
    await seedUpstreamModel(repo, {
      upstreamId: 'up_cand2',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://cand2.example.test',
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

    const seen: Array<{ readonly host: string; readonly body: Record<string, unknown> }> = [];
    const lookupManySpy = vi.spyOn(repo.openaiResponsesItems, 'lookupMany');
    let cand2HistoricalLookups = -1;

    await withMockedFetch(async request => {
      const host = new URL(request.url).hostname;
      const body = await request.json() as Record<string, unknown>;
      seen.push({ host, body });
      if (seen.length === 1) {
        return sseFor({
          responseId: 'resp_c1_turn1',
          output: [
            { type: 'reasoning', id: 'rs_c1', summary: [], encrypted_content: 'cand1_encrypted_blob' },
            textMessage('msg_c1_1', 'Cand 1 answer'),
          ],
        });
      }
      if (host === 'cand1.example.test' && body.previous_response_id === 'resp_c1_turn1') {
        return jsonResponse({
          error: {
            message: "Previous response with id 'resp_c1_turn1' not found.",
            type: 'invalid_request_error',
            param: 'previous_response_id',
            code: 'previous_response_not_found',
          },
        }, 400);
      }
      if (host === 'cand1.example.test') {
        // Clear spy right as Cand 1's expanded attempt fails so we witness 0 extra
        // historical DB reads when Cand 2 reuses the cached deferred expansion.
        lookupManySpy.mockClear();
        return jsonResponse({ error: { message: 'cand1 down', type: 'server_error' } }, 502);
      }
      cand2HistoricalLookups = lookupManySpy.mock.calls.length;
      return sseFor({
        responseId: 'resp_c2_turn2',
        output: [textMessage('msg_c2_2', 'Cand 2 failover answer')],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Start on cand1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;

      lookupManySpy.mockClear();
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          input: 'Continue after failover',
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(seen).toHaveLength(4);
      // Attempt 1: Cand 1 direct link -> 400 previous_response_not_found.
      expect(seen[1]!.host).toBe('cand1.example.test');
      expect(seen[1]!.body.previous_response_id).toBe('resp_c1_turn1');
      // Attempt 2: Cand 1 expanded replay (preserving Cand 1's encrypted_content) -> 502.
      expect(seen[2]!.host).toBe('cand1.example.test');
      expect(seen[2]!.body.previous_response_id).toBeUndefined();
      expect(JSON.stringify(seen[2]!.body.input)).toContain('cand1_encrypted_blob');
      // Attempt 3: Cand 2 reuses cached expansion (0 extra DB lookups) and strips Cand 1's incompatible reasoning blob.
      expect(seen[3]!.host).toBe('cand2.example.test');
      expect(seen[3]!.body.previous_response_id).toBeUndefined();
      expect(JSON.stringify(seen[3]!.body.input)).not.toContain('cand1_encrypted_blob');
      expect((seen[3]!.body.input as Array<{ type: string }>).some(item => item.type === 'reasoning')).toBe(false);
      expect(cand2HistoricalLookups).toBe(0);
    });
  });

  it('skips error metering on direct-link mismatch probes, meters direct-link 503s, and suppresses writes on unsupported previous_response_id', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_meter', key: 'sk-link-meter', serverSecret: '73'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_meter',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://meter.example.test',
        openaiResponsesRetentionSeconds: 3600,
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

    let failureKind: 'ok' | 'missing' | 'outage' | 'unsupported' = 'ok';
    let callCount = 0;

    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      callCount += 1;
      if (body.previous_response_id !== undefined) {
        if (failureKind === 'missing') {
          return jsonResponse({
            error: {
              message: `Previous response with id '${String(body.previous_response_id)}' not found.`,
              type: 'invalid_request_error',
              param: 'previous_response_id',
              code: 'previous_response_not_found',
            },
          }, 400);
        }
        if (failureKind === 'outage') {
          return jsonResponse({ error: { message: 'upstream overloaded', type: 'server_error' } }, 503);
        }
        if (failureKind === 'unsupported') {
          return jsonResponse({
            error: {
              message: "Unsupported parameter: 'previous_response_id'.",
              type: 'invalid_request_error',
              param: 'previous_response_id',
              code: 'unsupported_parameter',
            },
          }, 400);
        }
      }
      return sseFor({
        responseId: `resp_meter_${callCount}`,
        output: [textMessage(`msg_meter_${callCount}`, `Reply ${callCount}`)],
      });
    }, async () => {
      const totalErrorsNoOutput = async (): Promise<number> =>
        (await repo.performance.listAll()).reduce((sum, row) => sum + row.errorsNoOutput, 0);

      // Turn 1 -> upstream link resp_meter_1.
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Meter turn 1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(await totalErrorsNoOutput()).toBe(0);

      // Turn 2a: direct-link 400 previous_response_not_found probe -> succeeds on fallback with 0 errorsNoOutput.
      failureKind = 'missing';
      const t2a = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: t1Id, input: 'Meter turn 2a' },
      });
      expect(t2a.response.status, t2a.bodyText).toBe(200);
      const t2aId = (JSON.parse(t2a.bodyText) as { id: string }).id;
      expect(await totalErrorsNoOutput()).toBe(0);

      // Turn 2b: direct-link 503 -> DOES increment errorsNoOutput.
      failureKind = 'outage';
      const t2b = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: false, previous_response_id: t2aId, input: 'Meter turn 2b' },
      });
      expect(t2b.response.status).toBe(503);
      expect(await totalErrorsNoOutput()).toBe(1);

      // Turn 2c: direct-link unsupported_parameter -> retries statelessly, succeeds 200,
      // does NOT increment errorsNoOutput, AND suppresses both upstream_responses_state and responses_upstream_links writes.
      failureKind = 'unsupported';
      const upsertStateSpy = vi.spyOn(repo.upstreamResponsesState, 'upsert');
      const t2c = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: t2aId, input: 'Meter turn 2c' },
      });
      expect(t2c.response.status, t2c.bodyText).toBe(200);
      const t2cId = (JSON.parse(t2c.bodyText) as { id: string }).id;
      expect(await totalErrorsNoOutput()).toBe(1);
      expect(upsertStateSpy).toHaveBeenCalledTimes(0);
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t2cId, Date.now())).toBeNull();
    });
  });

  it('gives explicit client-carried suffix affinity precedence over upstream link priority without stripping reasoning', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_suffix_aff', key: 'sk-link-saff', serverSecret: '74'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    // Seed Cand A first (default first candidate) and Cand B as a separate model first to obtain Cand B's stamped reasoning item.
    await seedUpstreamModel(repo, {
      upstreamId: 'up_cand_a',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://cand-a.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: { id: 'gpt-shared', upstreamModelId: 'gpt-shared-wire' },
    });
    await seedUpstreamModel(repo, {
      upstreamId: 'up_cand_b',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://cand-b.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: { id: 'gpt-shared', upstreamModelId: 'gpt-shared-wire' },
      extraModels: [{ id: 'gpt-b-only', upstreamModelId: 'gpt-shared-wire', endpoints: { openaiResponses: {} } }],
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const seen: Array<{ readonly host: string; readonly body: Record<string, unknown> }> = [];

    await withMockedFetch(async request => {
      const host = new URL(request.url).hostname;
      const body = await request.json() as Record<string, unknown>;
      seen.push({ host, body });
      if (host === 'cand-b.example.test' && seen.length === 2) {
        return sseFor({
          responseId: 'resp_b_seed',
          model: 'gpt-shared-wire',
          output: [
            { type: 'reasoning', id: 'rs_b', summary: [], encrypted_content: 'cand_b_secret_reasoning' },
            textMessage('msg_b_seed', 'Cand B reasoning turn'),
          ],
        });
      }
      return sseFor({
        responseId: `resp_saff_${seen.length}`,
        model: 'gpt-shared-wire',
        output: [textMessage(`msg_saff_${seen.length}`, `From ${host}`)],
      });
    }, async () => {
      // Turn 1 anchors the upstream link on Cand A.
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-shared', stream: false, store: true, input: 'Anchor on Cand A' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(seen[0]!.host).toBe('cand-a.example.test');
      expect((await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now()))?.upstreamId).toBe('up_cand_a');

      // Obtain a reasoning item stamped with Cand B's affinity trailer.
      const seedB = await runResponses(makeEnv(), {
        body: { model: 'gpt-b-only', stream: false, store: false, input: 'Mint Cand B reasoning' },
      });
      expect(seedB.response.status, seedB.bodyText).toBe(200);
      const seedBBody = JSON.parse(seedB.bodyText) as { output: Array<{ type: string; id?: string; encrypted_content?: string; summary?: unknown[] }> };
      const stampedCandBReasoning = seedBBody.output.find(item => item.type === 'reasoning')!;
      expect(stampedCandBReasoning.encrypted_content).toBeDefined();

      // Turn 2 sends previous_response_id: t1Id (upstream link -> Cand A) WITH Cand B's stamped reasoning in suffix.
      // Explicit suffix affinity MUST win over upstream link priority, routing directly to Cand B first.
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-shared',
          stream: false,
          store: false,
          previous_response_id: t1Id,
          input: [
            stampedCandBReasoning,
            { type: 'message', role: 'user', content: 'Continue with Cand B reasoning' },
          ],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(seen).toHaveLength(3);
      expect(seen[2]!.host).toBe('cand-b.example.test');
      expect(seen[2]!.body.previous_response_id).toBeUndefined();
      const sentInput = seen[2]!.body.input as Array<{ type: string; encrypted_content?: string }>;
      expect(sentInput.some(item => item.type === 'reasoning' && item.encrypted_content === 'cand_b_secret_reasoning')).toBe(true);
    });
  });

  it('rewrites a system message at the start of a direct-linked continuation suffix when inlineSystem is rewrite-all', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_role', key: 'sk-link-role', serverSecret: '76'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_inline_sys',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://inline-sys.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: {
        options: stubUpstreamOptions({
          inlineSystem: 'rewrite-all',
        }),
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

    const wireBodies: Record<string, unknown>[] = [];
    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      wireBodies.push(body);
      const n = wireBodies.length;
      return sseFor({
        responseId: `resp_sys_${n}`,
        output: [textMessage(`msg_sys_${n}`, `Reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          input: [
            { type: 'message', role: 'system', content: 'Leading system prompt' },
            { type: 'message', role: 'user', content: 'Turn 1' },
          ],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect((wireBodies[0]!.input as Array<{ role: string }>)[0]!.role).toBe('system');

      // Direct-linked Turn 2 starts its suffix with a mid-conversation `system` message.
      // Because Turn 2 is a continuation, inlineSystem:'rewrite-all' must rewrite it to `user`.
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          input: [
            { type: 'message', role: 'system', content: 'Mid-conversation reminder' },
            { type: 'message', role: 'user', content: 'Turn 2' },
          ],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_sys_1');
      expect((wireBodies[1]!.input as Array<{ role: string }>).map(item => item.role)).toEqual(['user', 'user']);
    });
  });

  it('returns pre-stream 400 previous_response_not_found and deletes orphaned upstream link when a historical item is missing', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_missing_item', key: 'sk-link-miss', serverSecret: '75'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_miss',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://miss.example.test',
        openaiResponsesRetentionSeconds: 3600,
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

    let fetchCount = 0;

    await withMockedFetch(async () => {
      fetchCount += 1;
      return sseFor({
        responseId: `resp_miss_${fetchCount}`,
        output: [textMessage(`msg_miss_${fetchCount}`, `Reply ${fetchCount}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Will lose an item' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      const t1Snapshot = (await repo.openaiResponsesSnapshots.lookup(apiKey.id, t1Id, 0))!;
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

      // Remove one historical item directly from responses_items while leaving snapshot + upstream link intact.
      await db.prepare('DELETE FROM responses_items WHERE api_key_id = ? AND id = ?')
        .bind(apiKey.id, t1Snapshot.itemIds[0]!)
        .run();

      // store: true detects missing item at ingress before dialing upstream, returns 400, and deletes orphaned link.
      fetchCount = 0;
      const t2 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: t1Id, input: 'Follow-up' },
      });
      expect(t2.response.status).toBe(400);
      expect(JSON.parse(t2.bodyText)).toMatchObject({
        error: {
          type: 'invalid_request_error',
          param: 'previous_response_id',
          code: 'previous_response_not_found',
        },
      });
      expect(fetchCount).toBe(0);
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();

      // Re-seed an orphaned link and verify store: false also detects missing items pre-stream without dialing.
      await repo.responsesUpstreamLinks.upsert({
        apiKeyId: apiKey.id,
        downstreamResponseId: t1Id,
        upstreamId: 'up_miss',
        upstreamSessionKey: 'v2:dummy',
        upstreamModelId: 'gpt-test-wire',
        upstreamResponseId: 'resp_miss_1',
        expiresAt: Date.now() + 60_000,
        createdAt: Date.now(),
      });
      const t2NoStore = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: false, previous_response_id: t1Id, input: 'Follow-up no-store' },
      });
      expect(t2NoStore.response.status).toBe(400);
      expect(fetchCount).toBe(0);
      expect(await repo.responsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();
    });
  });
});
