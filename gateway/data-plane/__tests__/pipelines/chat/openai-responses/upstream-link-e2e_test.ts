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

// Complete 1x1 PNG followed by deterministic trailing bytes after IEND to
// exceed the 32 KiB spill threshold while keeping image_generation edit
// validation happy.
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
    const verifyItemsSpy = vi.spyOn(repo.openaiResponsesItems, 'verifyManyByIds');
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
      // Turn 1 (Day 1): large PNG spills to FileStore and records an upstream link.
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
      expect(seenRequests[0]!.host).toBe('stateful.example.test');

      const t1Link = await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Body.id, Date.now());
      expect(t1Link).not.toBeNull();
      expect(t1Link!.upstreamId).toBe('up_stateful');
      expect(t1Link!.upstreamResponseId).toBe('resp_up_1');

      const t1Snapshot = await repo.openaiResponsesSnapshots.lookup(apiKey.id, t1Body.id, 0);
      expect(t1Snapshot).not.toBeNull();
      const t1ItemIds = new Set(t1Snapshot!.itemIds);

      // Turn 2a (same UTC day): read-only verification without refreshing items.
      vi.setSystemTime(atDay(1, 10 * 60 * 1000));
      verifyItemsSpy.mockClear();
      refreshByIdsSpy.mockClear();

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
      expect(seenRequests[1]!.body.previous_response_id).toBe('resp_up_1');

      // Turn 2b (Day 3, cross-day): pins historical TTLs by ID at ingress without loading payloads/blobs.
      vi.setSystemTime(atDay(3, 5000));
      lookupManySpy.mockClear();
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

      // insertMany for Turn 2b calls lookupMany only for new Turn 2b IDs, never Turn 1 IDs.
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

      const t2Link = await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t2Body.id, Date.now());
      expect(t2Link).not.toBeNull();
      expect(t2Link!.upstreamResponseId).toBe('resp_up_3');

      // Turn 3 (Day 9): Turn 1 items remain visible under 7-day retention because Turn 2b refreshed them on Day 3;
      // primary 503 failover expands full 3-turn history for Candidate 2.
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
      expect(seenRequests[3]!.host).toBe('stateful.example.test');
      expect(seenRequests[3]!.body.previous_response_id).toBe('resp_up_3');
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
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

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

      expect(wireBodies[1]!.previous_response_id).toBe('resp_up_1');
      expect((wireBodies[1]!.tools as Array<{ name: string }>)[0]!.name).toBe('collaboration-optimize');
      expect(wireBodies[1]!.input).toHaveLength(1);
      expect((wireBodies[1]!.input as Array<{ type: string }>)[0]!.type).toBe('message');

      // Prefix-matched session lookup runs on fallback and misses after resp_up_1 is deleted.
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(1);

      expect(wireBodies[2]!.previous_response_id).toBeUndefined();
      expect((wireBodies[2]!.tools as Array<{ name: string }>)[0]!.name).toBe('collaboration-optimize');
      const retryInput = wireBodies[2]!.input as Array<{ type: string; role?: string; content?: unknown }>;
      expect(retryInput).toHaveLength(3);
      expect(retryInput.every(item => item.type === 'message')).toBe(true);
      expect(JSON.stringify(retryInput[0])).toContain('Turn 1 agent task');
      expect(JSON.stringify(retryInput[2])).toContain('Turn 2 agent follow-up');

      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();
      const t2Id = (JSON.parse(t2.bodyText) as { id: string }).id;
      expect((await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t2Id, Date.now()))?.upstreamResponseId).toBe('resp_up_3');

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

    // Seed upstream-b first to anchor Turn 1 there; upstream-a is appended later
    // as a competing candidate under randomizeUpstreams.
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

      await seedUpstreamModel(repo, {
        upstreamId: 'upstream-a',
        config: makeTestCustomUpstreamConfig({
          baseUrl: 'https://upstream-a.example.test',
          openaiResponsesRetentionSeconds: 3600,
        }),
      });

      const randomValues = [0.0, 0.99];
      let randomIndex = 0;
      vi.spyOn(Math, 'random').mockImplementation(() => randomValues[randomIndex++ % randomValues.length]!);

      hosts.length = 0;
      for (let i = 0; i < 2; i++) {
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
      expect(hosts).toEqual(['upstream-b.example.test', 'upstream-b.example.test']);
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
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t2NoStoreBody.id, Date.now())).toBeNull();
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

      // Rotating upstream apiKey changes upstreamSessionKey, skipping the direct link.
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

      // Restoring apiKey and changing upstreamModelId skips the direct link.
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
        // Sub-turn 1 runs after deferred history expands for run-hosted-tools and
        // chains via Turn 1's prefix-matched session.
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
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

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
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t2ImageEditBody.id, Date.now())).toBeNull();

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
      // Cand 1 expanded replay keeps Cand 1's encrypted_content before failing 502.
      expect(seen[2]!.host).toBe('cand1.example.test');
      expect(seen[2]!.body.previous_response_id).toBeUndefined();
      expect(JSON.stringify(seen[2]!.body.input)).toContain('cand1_encrypted_blob');
      // Cand 2 reuses cached expansion without extra DB lookups and strips Cand 1's reasoning blob.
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

      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Meter turn 1' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(await totalErrorsNoOutput()).toBe(0);

      failureKind = 'missing';
      const t2a = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: t1Id, input: 'Meter turn 2a' },
      });
      expect(t2a.response.status, t2a.bodyText).toBe(200);
      const t2aId = (JSON.parse(t2a.bodyText) as { id: string }).id;
      expect(await totalErrorsNoOutput()).toBe(0);

      failureKind = 'outage';
      const t2b = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: false, previous_response_id: t2aId, input: 'Meter turn 2b' },
      });
      expect(t2b.response.status).toBe(503);
      expect(await totalErrorsNoOutput()).toBe(1);

      failureKind = 'unsupported';
      const lookupPrefixSpy = vi.spyOn(repo.upstreamResponsesState, 'lookupLongestPrefix');
      const upsertStateSpy = vi.spyOn(repo.upstreamResponsesState, 'upsert');
      const callsBeforeUnsupported = callCount;
      const t2c = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, previous_response_id: t2aId, input: 'Meter turn 2c' },
      });
      expect(t2c.response.status, t2c.bodyText).toBe(200);
      const t2cId = (JSON.parse(t2c.bodyText) as { id: string }).id;
      expect(callCount - callsBeforeUnsupported).toBe(2);
      expect(lookupPrefixSpy).toHaveBeenCalledTimes(0);
      expect(await totalErrorsNoOutput()).toBe(1);
      expect(upsertStateSpy).toHaveBeenCalledTimes(0);
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t2cId, Date.now())).toBeNull();
    });
  });

  it('gives explicit client-carried suffix affinity precedence over upstream link priority without stripping reasoning', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_suffix_aff', key: 'sk-link-saff', serverSecret: '74'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    // Cand A serves gpt-shared first; Cand B serves gpt-shared and gpt-b-only so
    // a dedicated turn can mint Cand B's stamped reasoning item.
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
      const t1 = await runResponses(makeEnv(), {
        body: { model: 'gpt-shared', stream: false, store: true, input: 'Anchor on Cand A' },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(seen[0]!.host).toBe('cand-a.example.test');
      expect((await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now()))?.upstreamId).toBe('up_cand_a');

      const seedB = await runResponses(makeEnv(), {
        body: { model: 'gpt-b-only', stream: false, store: false, input: 'Mint Cand B reasoning' },
      });
      expect(seedB.response.status, seedB.bodyText).toBe(200);
      const seedBBody = JSON.parse(seedB.bodyText) as { output: Array<{ type: string; id?: string; encrypted_content?: string; summary?: unknown[] }> };
      const stampedCandBReasoning = seedBBody.output.find(item => item.type === 'reasoning')!;
      expect(stampedCandBReasoning.encrypted_content).toBeDefined();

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
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).not.toBeNull();

      await db.prepare('DELETE FROM responses_items WHERE api_key_id = ? AND id = ?')
        .bind(apiKey.id, t1Snapshot.itemIds[0]!)
        .run();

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
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();

      await repo.openaiResponsesUpstreamLinks.insert({
        apiKeyId: apiKey.id,
        downstreamResponseId: t1Id,
        upstreamId: 'up_miss',
        upstreamSessionKey: 'v1:dummy',
        upstreamModelId: 'gpt-test-wire',
        upstreamResponseId: 'resp_miss_1',
        expiresAt: Date.now() + 60_000,
      });
      const t2NoStore = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: false, previous_response_id: t1Id, input: 'Follow-up no-store' },
      });
      expect(t2NoStore.response.status).toBe(400);
      expect(fetchCount).toBe(0);
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();
    });
  });

  it('suppresses direct upstream links for snapshots retaining additional_tools or tool_search_output until compaction replaces them', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_dyn_tools', key: 'sk-link-dyn', serverSecret: '77'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_dyn',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://dyn.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: {
        options: stubUpstreamOptions({
          emptyToolsToolChoiceNone: true,
          openaiResponsesCustomTools: 'shim',
          openaiResponsesCollaboration: 'shim',
          openaiResponsesNullUnresolvedFunctionCallNamespace: true,
          openaiResponsesCompaction: 'native',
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
      if (n === 2) {
        return sseFor({
          responseId: 'resp_dyn_2',
          output: [
            {
              type: 'function_call',
              id: 'fc_dyn_custom',
              call_id: 'call_dyn_custom',
              name: 'run_sql_dyn',
              arguments: JSON.stringify({ input: 'SELECT 42' }),
              status: 'completed',
            },
            {
              type: 'function_call',
              id: 'fc_dyn_collab',
              call_id: 'call_dyn_collab',
              namespace: 'collaboration-optimize',
              name: 'spawn_agent',
              arguments: JSON.stringify({ message: { text: 'hi' } }),
              status: 'completed',
            },
          ],
        });
      }
      if (n === 3) {
        return sseFor({
          responseId: 'resp_dyn_3',
          output: [{
            type: 'compaction',
            id: 'cmp_dyn_3',
            encrypted_content: 'COMPACTED_DYN_STATE',
          }],
        });
      }
      if (n === 5) {
        return sseFor({
          responseId: 'resp_dyn_5',
          output: [
            {
              type: 'tool_search_output',
              id: 'tso_dyn_5',
              status: 'completed',
              tools: [{ type: 'custom', name: 'late_custom', description: 'Late custom tool' }],
            },
            textMessage('msg_dyn_5', 'Loaded late_custom'),
          ],
        });
      }
      return sseFor({
        responseId: `resp_dyn_${n}`,
        output: [textMessage(`msg_dyn_${n}`, `Reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          tools: [],
          input: [
            {
              type: 'additional_tools',
              tools: [
                { type: 'custom', name: 'run_sql_dyn', description: 'Dynamic SQL' },
                {
                  type: 'namespace',
                  name: 'collaboration',
                  description: 'Collab',
                  tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: { message: { type: 'object', properties: { text: { type: 'string' } } } } } }],
                },
                {
                  type: 'namespace',
                  name: 'mcp_ns',
                  description: 'MCP',
                  tools: [{ type: 'function', name: 'search_docs', parameters: { type: 'object', properties: {} } }],
                },
              ],
            },
            { type: 'message', role: 'user', content: 'Remember dynamic tools' },
          ],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now())).toBeNull();

      // Turn 2 expands Turn 1 so all shims and shapers see Turn 1's additional_tools,
      // while prefix-hash matching still sends only Turn 2's suffix over the wire.
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          tools: [],
          previous_response_id: t1Id,
          input: [
            { type: 'message', role: 'user', content: 'Call dynamic tools now' },
            { type: 'function_call', call_id: 'call_bare_1', name: 'search_docs', arguments: '{}' },
            { type: 'function_call_output', call_id: 'call_bare_1', output: 'ok' },
          ],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      const t2Body = JSON.parse(t2.bodyText) as { id: string; output: Array<{ type: string; name?: string; namespace?: string; input?: string }> };
      expect(wireBodies[1]!.previous_response_id).toBe('resp_dyn_1');
      expect(wireBodies[1]!.tool_choice).not.toBe('none');
      const bareCall = (wireBodies[1]!.input as Array<{ type?: string; name?: string; namespace?: unknown }>)
        .find(item => item.type === 'function_call' && item.name === 'search_docs');
      expect(bareCall?.namespace).toBeNull();
      expect(t2Body.output.some(item => item.type === 'custom_tool_call' && item.name === 'run_sql_dyn' && item.input === 'SELECT 42')).toBe(true);
      expect(t2Body.output.some(item => item.type === 'function_call' && item.namespace === 'collaboration' && item.name === 'spawn_agent')).toBe(true);
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t2Body.id, Date.now())).toBeNull();

      // Compaction replaces history without additional_tools/tool_search_output, re-enabling direct links.
      const t3Compact = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t2Body.id,
          input: [{ type: 'compaction_trigger' }],
        },
      });
      expect(t3Compact.response.status, t3Compact.bodyText).toBe(200);
      const t3Id = (JSON.parse(t3Compact.bodyText) as { id: string }).id;
      expect((await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t3Id, Date.now()))?.upstreamResponseId).toBe('resp_dyn_3');

      const t4Direct = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t3Id,
          input: 'After compaction',
        },
      });
      expect(t4Direct.response.status, t4Direct.bodyText).toBe(200);
      const t4Id = (JSON.parse(t4Direct.bodyText) as { id: string }).id;
      expect(wireBodies[3]!.previous_response_id).toBe('resp_dyn_3');

      // Upstream-emitted tool_search_output in output also suppresses link write for that turn.
      const t5OutputDecl = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t4Id,
          input: 'Search tools',
        },
      });
      expect(t5OutputDecl.response.status, t5OutputDecl.bodyText).toBe(200);
      const t5Id = (JSON.parse(t5OutputDecl.bodyText) as { id: string }).id;
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t5Id, Date.now())).toBeNull();
    });
  });

  it('bypasses direct upstream linking when custom-tool or collaboration shims activate so historical collision checks remain exact without unspilling blobs', async () => {
    const db = await createSqliteTestDb();
    const files = new MemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_link_shims', key: 'sk-link-shims', serverSecret: '78'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });

    await seedUpstreamModel(repo, {
      upstreamId: 'up_shims',
      config: makeTestCustomUpstreamConfig({
        baseUrl: 'https://shims.example.test',
        openaiResponsesRetentionSeconds: 3600,
      }),
      model: {
        options: stubUpstreamOptions({
          openaiResponsesCustomTools: 'shim',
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

    const largeImageUrl = makeLargePngDataUrl(9);
    const wireBodies: Record<string, unknown>[] = [];
    const getStreamSpy = vi.spyOn(files, 'getStream');

    await withMockedFetch(async request => {
      const body = await request.json() as Record<string, unknown>;
      wireBodies.push(body);
      const n = wireBodies.length;
      if (n === 1) {
        return sseFor({
          responseId: 'resp_shim_1',
          output: [{
            type: 'function_call',
            id: 'fc_exec_1',
            call_id: 'call_exec_1',
            name: 'exec',
            arguments: '{"cmd":"ls"}',
            status: 'completed',
          }],
        });
      }
      if (n === 3) {
        return sseFor({
          responseId: 'resp_shim_3',
          output: [{
            type: 'function_call',
            id: 'fc_col_occ',
            call_id: 'call_col_occ',
            namespace: 'collaboration-optimize',
            name: 'existing_fn',
            arguments: '{}',
            status: 'completed',
          }],
        });
      }
      return sseFor({
        responseId: `resp_shim_${n}`,
        output: [textMessage(`msg_shim_${n}`, `Reply ${n}`)],
      });
    }, async () => {
      const t1 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          tools: [
            { type: 'function', name: 'exec', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
          ],
          input: [{
            type: 'message',
            role: 'user',
            content: [
              { type: 'input_image', image_url: largeImageUrl },
              { type: 'input_text', text: 'Run exec' },
            ],
          }],
        },
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Id = (JSON.parse(t1.bodyText) as { id: string }).id;
      expect((await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t1Id, Date.now()))?.upstreamResponseId).toBe('resp_shim_1');

      getStreamSpy.mockClear();
      // Turn 2 introduces a custom tool named `exec` on top of a live link:
      // custom-tool shim bypasses direct link so it inspects Turn 1's `exec`
      // call and allocates `exec_2` while prefix-hash matching sends only the
      // suffix with zero blob reads.
      const t2 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t1Id,
          tools: [{ type: 'custom', name: 'exec', description: 'Custom exec' }],
          input: [{ type: 'function_call_output', call_id: 'call_exec_1', output: 'ok' }],
        },
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      expect(getStreamSpy).toHaveBeenCalledTimes(0);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_shim_1');
      expect((wireBodies[1]!.input as unknown[]).length).toBe(1);
      expect((wireBodies[1]!.tools as Array<{ type: string; name: string }>)[0]!.name).toBe('exec_2');

      // Turn 3's output contains a `collaboration-optimize` call, suppressing
      // direct link creation so Turn 4's collaboration shim avoids colliding.
      const t3 = await runResponses(makeEnv(), {
        body: { model: 'gpt-test', stream: false, store: true, input: 'Occupy collaboration-optimize' },
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      const t3Id = (JSON.parse(t3.bodyText) as { id: string }).id;
      expect(await repo.openaiResponsesUpstreamLinks.lookup(apiKey.id, t3Id, Date.now())).toBeNull();

      const t4 = await runResponses(makeEnv(), {
        body: {
          model: 'gpt-test',
          stream: false,
          store: true,
          previous_response_id: t3Id,
          tools: [{
            type: 'namespace',
            name: 'collaboration',
            description: 'Collab',
            tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: {} } }],
          }],
          input: [{ type: 'function_call_output', call_id: 'call_col_occ', output: 'ok' }],
        },
      });
      expect(t4.response.status, t4.bodyText).toBe(200);
      expect(wireBodies[3]!.previous_response_id).toBe('resp_shim_3');
      expect((wireBodies[3]!.tools as Array<{ type: string; name: string }>)[0]!.name).toBe('collaboration-optimize-2');
    });
  });
});
