import { describe, expect, it, vi } from 'vitest';

import { mountHttpEntryApp, seedUpstreamModel } from './fixtures.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCustomUpstreamConfig,
} from '../../common/test-fixtures.ts';
import { resolveClientSettings } from '@floway-dev/gateway-contracts';
import { FileDumpStore } from '@floway-dev/gateway-dump';
import { SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { initBackgroundSchedulerResolver } from '@floway-dev/gateway-runtime';
import { trackBackground } from '@floway-dev/gateway-runtime/testing';
import type { FileStore } from '@floway-dev/platform';
import { encodeBase64 } from '@floway-dev/protocols/common';
import type { OpenAIResponsesOutputItemEx } from '@floway-dev/protocols/openai-responses';
import { jsonResponse, MemoryFileStore, sseResponse, withMockedFetch } from '@floway-dev/test-utils';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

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

const chunkedBodyStream = (raw: string, chunkSize = 4096): ReadableStream<Uint8Array> => {
  const bytes = textEncoder.encode(raw);
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + chunkSize, bytes.byteLength);
      controller.enqueue(bytes.subarray(offset, end));
      offset = end;
    },
  });
};

const createTrackedMemoryFileStore = () => {
  const inner = new MemoryFileStore();
  const liveKeys = new Set<string>();
  const store: FileStore = {
    async put(key, body) {
      await inner.put(key, body);
      liveKeys.add(key);
    },
    async putStream(key, body) {
      await inner.putStream(key, body);
      liveKeys.add(key);
    },
    get: key => inner.get(key),
    getStream: key => inner.getStream(key),
    async deleteKeys(keys) {
      await inner.deleteKeys(keys);
      for (const key of keys) liveKeys.delete(key);
    },
  };
  return { store, liveKeys };
};

const makeLargeFixtures = () => {
  const pngBytes = new Uint8Array(36 * 1024);
  pngBytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  for (let i = 8; i < pngBytes.length; i += 1) pngBytes[i] = (i * 37 + 13) & 0xff;
  const largeImageUrl = `data:image/png;base64,${encodeBase64(pngBytes)}`;
  const largeUtf8Text = `Header "quoted" \\ path\n中文😀\t${'stream-inbound-line\n'.repeat(2_000)}`;
  const largeInstructions = `System instructions\n${'rule-line\n'.repeat(4_000)}`;
  return { largeImageUrl, largeUtf8Text, largeInstructions };
};

describe('POST /responses streaming inbound JSON spill end-to-end', () => {
  it('streams > 32 KiB blobs via putStream, adopts zero-copy on store:true, hits Mode 2 with 0 FileStore reads on Turn 2, and cleans up deduped duplicates', async () => {
    const db = await createSqliteTestDb();
    const { store: files, liveKeys } = createTrackedMemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_stream_spill_1', key: 'sk-spill-1', serverSecret: '55'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      config: makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: 3600 }),
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const { largeImageUrl, largeUtf8Text, largeInstructions } = makeLargeFixtures();
    const putStreamSpy = vi.spyOn(files, 'putStream');
    const putSpy = vi.spyOn(files, 'put');
    const getSpy = vi.spyOn(files, 'get');

    const wireBodies: Record<string, unknown>[] = [];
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
      const postStream = async (body: unknown) => {
        const bg: Promise<unknown>[] = [];
        const env = makeEnv();
        const app = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env, { bg });
        try {
          const request = new Request('https://gateway.test/v1/responses', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: chunkedBodyStream(JSON.stringify(body), 4096),
            duplex: 'half',
          } as RequestInit);
          const response = await app.fetch(request);
          const bodyText = await response.text();
          await Promise.all(bg);
          return { response, bodyText };
        } finally {
          initBackgroundSchedulerResolver(_c => trackBackground);
        }
      };

      // Turn 1: implicit EasyInputMessage with > 32 KiB PNG data URL + > 32 KiB UTF-8 text + > 32 KiB instructions.
      const t1 = await postStream({
        model: 'gpt-test',
        stream: false,
        store: true,
        instructions: largeInstructions,
        input: [{
          role: 'user',
          content: [
            { type: 'input_image', image_url: largeImageUrl },
            { type: 'input_text', text: largeUtf8Text },
          ],
        }],
      });
      expect(t1.response.status, t1.bodyText).toBe(200);
      const t1Json = JSON.parse(t1.bodyText) as { id: string; instructions: string };
      // Large top-level `instructions` stays inline so `completeResponseResource` echoes it cleanly.
      expect(t1Json.instructions).toBe(largeInstructions);

      // Both input blobs streamed directly via `putStream`, with ZERO double-write (`put`)!
      expect(putStreamSpy).toHaveBeenCalledTimes(2);
      expect(putSpy).toHaveBeenCalledTimes(0);

      const spilledKeysFromStream = putStreamSpy.mock.calls.map(call => call[0]).toSorted();
      const adoptedRows = (await db.prepare(
        'SELECT file_key FROM responses_item_blobs ORDER BY file_key',
      ).all<{ file_key: string }>()).results.map(r => r.file_key);
      expect(adoptedRows).toEqual(spilledKeysFromStream);

      // Every row in `spilled_files` is owned (0 staged or retired orphans).
      const spillStates = (await db.prepare(
        'SELECT file_key, owner_kind, state FROM spilled_files ORDER BY file_key',
      ).all<{ file_key: string; owner_kind: string; state: string }>()).results;
      expect(spillStates).toEqual(spilledKeysFromStream.map(fileKey => ({
        file_key: fileKey,
        owner_kind: 'responses-item-blob',
        state: 'owned',
      })));
      expect([...liveKeys].toSorted()).toEqual(spilledKeysFromStream);

      // Turn 2: Mode 2 stateful hit must perform ZERO FileStore reads!
      getSpy.mockClear();
      const t2 = await postStream({
        model: 'gpt-test',
        stream: false,
        store: true,
        previous_response_id: t1Json.id,
        input: 'Tiny follow-up 2',
      });
      expect(t2.response.status, t2.bodyText).toBe(200);
      const t2Id = (JSON.parse(t2.bodyText) as { id: string }).id;
      expect(getSpy).toHaveBeenCalledTimes(0);
      expect(wireBodies[1]!.previous_response_id).toBe('resp_up_1');

      // Turn 3: Upstream mismatch triggers stateless fallback and materializes byte-identical original strings.
      getSpy.mockClear();
      const t3 = await postStream({
        model: 'gpt-test',
        stream: false,
        store: true,
        previous_response_id: t2Id,
        input: 'Follow-up after eviction 3',
      });
      expect(t3.response.status, t3.bodyText).toBe(200);
      expect(getSpy).toHaveBeenCalledTimes(2);
      const retryInput = wireBodies[3]!.input as Array<{ content?: unknown }>;
      expect(retryInput[0]!.content).toEqual([
        { type: 'input_image', image_url: largeImageUrl },
        { type: 'input_text', text: largeUtf8Text },
      ]);

      // Turn 4: Resending the exact same Turn 1 message deduplicates via itemHash and
      // immediately cleans up the newly staged inbound blobs without disturbing owned ones!
      const t4 = await postStream({
        model: 'gpt-test',
        stream: false,
        store: true,
        input: [{
          role: 'user',
          content: [
            { type: 'input_image', image_url: largeImageUrl },
            { type: 'input_text', text: largeUtf8Text },
          ],
        }],
      });
      expect(t4.response.status, t4.bodyText).toBe(200);
      expect(
        (await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state != 'owned'").first<{ count: number }>())?.count,
      ).toBe(0);
      expect([...liveKeys].toSorted()).toEqual(spilledKeysFromStream);
    });
  });

  it('leaves zero orphaned files or spilled_files rows on store:false, 400 validation errors, malformed JSON, mid-upload aborts, and mid-SSE disconnects', async () => {
    const db = await createSqliteTestDb();
    const { store: files, liveKeys } = createTrackedMemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_stream_cleanup', key: 'sk-clean', serverSecret: '66'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      config: makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: 0 }),
    });

    const makeEnv = () => createTestPipelineEnv({
      auth: {
        apiKey,
        clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
      },
      repo,
      fileStore: files,
    });

    const { largeImageUrl, largeUtf8Text } = makeLargeFixtures();
    const putStreamSpy = vi.spyOn(files, 'putStream');

    const assertZeroLeaks = async (label: string) => {
      expect(liveKeys.size, `${label}: liveKeys`).toBe(0);
      expect(
        (await db.prepare('SELECT COUNT(*) AS count FROM spilled_files').first<{ count: number }>())?.count,
        `${label}: spilled_files`,
      ).toBe(0);
      expect(
        (await db.prepare('SELECT COUNT(*) AS count FROM responses_item_blobs').first<{ count: number }>())?.count,
        `${label}: responses_item_blobs`,
      ).toBe(0);
    };

    const runRequest = async (request: Request, consumeBody = true) => {
      const bg: Promise<unknown>[] = [];
      const env = makeEnv();
      const app = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env, { bg });
      try {
        const response = await app.fetch(request);
        const bodyText = consumeBody ? await response.text() : '';
        await Promise.all(bg);
        return { response, bodyText };
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }
    };

    await withMockedFetch(async () => sseFor({
      responseId: 'resp_cleanup_1',
      output: [textMessage('msg_cleanup_1', 'Done')],
    }), async () => {
      // 1. store: false (using shorthand > 32 KiB string input!)
      const storeFalse = await runRequest(new Request('https://gateway.test/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chunkedBodyStream(JSON.stringify({ model: 'gpt-test', stream: false, store: false, input: largeUtf8Text })),
        duplex: 'half',
      } as RequestInit));
      expect(storeFalse.response.status, storeFalse.bodyText).toBe(200);
      expect(putStreamSpy).toHaveBeenCalledTimes(1);
      await assertZeroLeaks('store:false');

      // 2. 400 validation error (missing `model` after > 32 KiB `input` already spilled!)
      putStreamSpy.mockClear();
      const validationErr = await runRequest(new Request('https://gateway.test/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chunkedBodyStream(JSON.stringify({
          input: [{ type: 'message', role: 'user', content: [{ type: 'input_image', image_url: largeImageUrl }] }],
        })),
        duplex: 'half',
      } as RequestInit));
      expect(validationErr.response.status).toBe(400);
      expect(putStreamSpy).toHaveBeenCalledTimes(1);
      await assertZeroLeaks('400-validation');

      // 3. Malformed JSON AFTER > 32 KiB `input` string already spilled
      putStreamSpy.mockClear();
      const malformedRaw = `{"input":${JSON.stringify(largeUtf8Text)}, "broken": `;
      const malformedRes = await runRequest(new Request('https://gateway.test/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: chunkedBodyStream(malformedRaw),
        duplex: 'half',
      } as RequestInit));
      expect(malformedRes.response.status).toBe(400);
      expect(JSON.parse(malformedRes.bodyText)).toMatchObject({
        error: { code: 'invalid_json', message: 'OpenAI Responses request body must be valid JSON.' },
      });
      expect(putStreamSpy).toHaveBeenCalledTimes(1);
      await assertZeroLeaks('malformed-json');

      // 4. Client abort mid-upload while a > 32 KiB string is actively mid-spill and blocked on pull
      putStreamSpy.mockClear();
      const uploadAbort = new AbortController();
      let step = 0;
      const openMidSpillPrefix = `{"model":"gpt-test","input":${JSON.stringify(largeUtf8Text).slice(0, -1)}`;
      const abortingUpload = new ReadableStream<Uint8Array>({
        pull(controller) {
          step += 1;
          if (step === 1) {
            controller.enqueue(textEncoder.encode(openMidSpillPrefix));
            return;
          }
          // Block waiting for the next client packet while triggering abort asynchronously.
          queueMicrotask(() => {
            uploadAbort.abort(new DOMException('client disconnected mid-upload', 'AbortError'));
          });
          return new Promise(() => {});
        },
      });
      const abortedRes = await runRequest(new Request('https://gateway.test/v1/responses', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: abortingUpload,
        signal: uploadAbort.signal,
        duplex: 'half',
      } as RequestInit));
      expect(abortedRes.response.status).toBe(499);
      expect(putStreamSpy).toHaveBeenCalledTimes(1);
      await assertZeroLeaks('mid-upload-abort');
    });

    // 5. Mid-SSE client cancel on store:true before response.completed arrives
    putStreamSpy.mockClear();
    await withMockedFetch(async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(textEncoder.encode(
          `event: response.created\ndata: ${JSON.stringify({
            type: 'response.created',
            sequence_number: 0,
            response: { id: 'resp_sse_cancel', object: 'response', model: 'gpt-test-wire', status: 'in_progress', output: [], error: null, incomplete_details: null },
          })}\n\n`,
        ));
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }), async () => {
      const bg: Promise<unknown>[] = [];
      const env = makeEnv();
      const app = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env, { bg });
      try {
        const response = await app.fetch(new Request('https://gateway.test/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: chunkedBodyStream(JSON.stringify({ model: 'gpt-test', stream: true, store: true, input: largeUtf8Text })),
          duplex: 'half',
        } as RequestInit));
        expect(response.status).toBe(200);
        const reader = response.body!.getReader();
        const first = await reader.read();
        expect(first.done).toBe(false);
        await reader.cancel('client closed SSE early');
        reader.releaseLock();
        await Promise.all(bg);
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }
      expect(putStreamSpy).toHaveBeenCalledTimes(1);
      await assertZeroLeaks('sse-mid-stream-cancel');
    });
  });

  it('captures verbatim raw inbound request body in FileDumpStore while streaming JSON spills for both valid and malformed requests', async () => {
    const db = await createSqliteTestDb();
    const { store: files } = createTrackedMemoryFileStore();
    const repo = new SqlRepo(db, files);
    const dumpStore = new FileDumpStore(db, files);
    const apiKey = makeTestApiKey({
      id: 'key_stream_dump',
      key: 'sk-dump',
      serverSecret: '77'.repeat(32),
      dumpRetentionSeconds: 3600,
    });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      config: makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: 0 }),
    });

    const makeEnvWithRealDump = () => {
      const env = createTestPipelineEnv({
        auth: {
          apiKey,
          clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
        },
        repo,
        fileStore: files,
      });
      return {
        ...env,
        bindings: { ...env.bindings, dumpStore },
      };
    };

    const { largeImageUrl, largeUtf8Text } = makeLargeFixtures();
    const validRaw = JSON.stringify({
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
    });

    const putStreamSpy = vi.spyOn(files, 'putStream');

    await withMockedFetch(async () => sseFor({
      responseId: 'resp_dump_1',
      output: [textMessage('msg_dump_1', 'Dumped reply')],
    }), async () => {
      const bg1: Promise<unknown>[] = [];
      const env1 = makeEnvWithRealDump();
      const app1 = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env1, { bg: bg1 });
      try {
        const res1 = await app1.fetch(new Request('https://gateway.test/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: chunkedBodyStream(validRaw, 4096),
          duplex: 'half',
        } as RequestInit));
        expect(res1.status).toBe(200);
        await res1.text();
        await Promise.all(bg1);
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }

      // Both inbound blobs were streamed via putStream and adopted in responses_item_blobs.
      expect(putStreamSpy.mock.calls.some(([key]) => key.startsWith('responses-items/v2/blobs/'))).toBe(true);
      expect(
        (await db.prepare('SELECT COUNT(*) AS count FROM responses_item_blobs').first<{ count: number }>())?.count,
      ).toBe(2);

      // FileDumpStore persisted the exact byte-for-byte raw inbound JSON body.
      const listed1 = await dumpStore.list(apiKey.id, { limit: 10 });
      expect(listed1).toHaveLength(1);
      const record1 = await dumpStore.get(apiKey.id, listed1[0]!.id);
      expect(record1).not.toBeNull();
      expect(textDecoder.decode(record1!.request.body)).toBe(validRaw);
      expect(record1!.meta.requestBytes).toBe(textEncoder.encode(validRaw).byteLength);

      // Malformed JSON after spilling a > 32 KiB string still captures the full verbatim raw body
      // while cleaning up the spilled inbound blob!
      const malformedRaw = `{"input":${JSON.stringify(largeUtf8Text)},"trailing_garbage":???}`;
      const bg2: Promise<unknown>[] = [];
      const env2 = makeEnvWithRealDump();
      const app2 = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env2, { bg: bg2 });
      try {
        const res2 = await app2.fetch(new Request('https://gateway.test/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: chunkedBodyStream(malformedRaw, 4096),
          duplex: 'half',
        } as RequestInit));
        expect(res2.status).toBe(400);
        await res2.text();
        await Promise.all(bg2);
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }

      const listed2 = await dumpStore.list(apiKey.id, { limit: 10 });
      expect(listed2).toHaveLength(2);
      const badRecord = await dumpStore.get(apiKey.id, listed2[0]!.id);
      expect(badRecord).not.toBeNull();
      expect(textDecoder.decode(badRecord!.request.body)).toBe(malformedRaw);
      expect(badRecord!.meta.requestBytes).toBe(textEncoder.encode(malformedRaw).byteLength);
      // Zero leftover staged inbound blobs in spilled_files!
      expect(
        (await db.prepare("SELECT COUNT(*) AS count FROM spilled_files WHERE state != 'owned'").first<{ count: number }>())?.count,
      ).toBe(0);
    });
  });

  it('streams > 32 KiB input on POST /v1/responses/compact and cleans up temporary inbound blobs', async () => {
    const db = await createSqliteTestDb();
    const { store: files, liveKeys } = createTrackedMemoryFileStore();
    const repo = new SqlRepo(db, files);
    const apiKey = makeTestApiKey({ id: 'key_stream_compact', key: 'sk-compact', serverSecret: '88'.repeat(32) });
    await repo.apiKeys.save(apiKey);
    await seedUpstreamModel(repo, {
      config: makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: 0 }),
    });

    const env = createTestPipelineEnv({
      auth: { apiKey },
      repo,
      fileStore: files,
    });
    const { largeUtf8Text } = makeLargeFixtures();
    const putStreamSpy = vi.spyOn(files, 'putStream');

    await withMockedFetch(async request => {
      const parsed = await request.json() as { input: Array<{ content: string }> };
      expect(parsed.input[0]!.content).toBe(largeUtf8Text);
      return jsonResponse({
        id: 'resp_cmp_stream_1',
        object: 'response.compaction',
        created_at: 1_700_000_000,
        output: [{ type: 'compaction', id: 'cmp_1', encrypted_content: 'opaque' }],
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 },
      }, 200);
    }, async () => {
      const bg: Promise<unknown>[] = [];
      const app = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponsesCompact, env, {
        path: '/v1/responses/compact',
        bg,
      });
      try {
        const res = await app.fetch(new Request('https://gateway.test/v1/responses/compact', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: chunkedBodyStream(JSON.stringify({ model: 'gpt-test', input: largeUtf8Text }), 4096),
          duplex: 'half',
        } as RequestInit));
        expect(res.status).toBe(200);
        await res.text();
        await Promise.all(bg);
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }
    });

    expect(putStreamSpy).toHaveBeenCalledTimes(1);
    expect(liveKeys.size).toBe(0);
    expect(
      (await db.prepare('SELECT COUNT(*) AS count FROM spilled_files').first<{ count: number }>())?.count,
    ).toBe(0);
  });

  it('surfaces 500 panic on putStream infraError even when cleanup deleteKeys fails, avoids deadlock on prepareRequestBody rejection, and preserves empty vs whitespace 400 parity', async () => {
    const db = await createSqliteTestDb();
    const { store: baseFiles, liveKeys } = createTrackedMemoryFileStore();
    const repo = new SqlRepo(db, baseFiles);
    const dumpStore = new FileDumpStore(db, baseFiles);
    const apiKey = makeTestApiKey({
      id: 'key_stream_edge_cases',
      key: 'sk-edge',
      serverSecret: '99'.repeat(32),
      dumpRetentionSeconds: 3600,
    });
    await repo.apiKeys.save(apiKey);
    await repo.clientSettings.save('key', apiKey.id, { openaiResponsesRetentionSeconds: 86400 });
    await seedUpstreamModel(repo, {
      config: makeTestCustomUpstreamConfig({ openaiResponsesRetentionSeconds: 0 }),
    });

    const { largeUtf8Text } = makeLargeFixtures();

    // 1. Mid-upload `putStream` infraError + failing cleanup `deleteKeys`:
    // response must still be a 500 JSON panic envelope carrying the causal `putStream` error,
    // without hanging `dumpWriter` or masking the error behind cleanup failure.
    const putStreamFailure = new Error('simulated R2 putStream outage');
    const cleanupFailure = new Error('simulated R2 deleteKeys outage');
    const failingFiles: FileStore = {
      ...baseFiles,
      putStream: () => Promise.reject(putStreamFailure),
      deleteKeys: () => Promise.reject(cleanupFailure),
    };
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const bg1: Promise<unknown>[] = [];
      const env1Base = createTestPipelineEnv({
        auth: {
          apiKey,
          clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
        },
        repo,
        fileStore: failingFiles,
      });
      const env1 = { ...env1Base, bindings: { ...env1Base.bindings, dumpStore } };
      const app1 = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env1, { bg: bg1 });
      try {
        const res = await app1.fetch(new Request('https://gateway.test/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: chunkedBodyStream(JSON.stringify({ model: 'gpt-test', stream: false, input: largeUtf8Text }), 4096),
          duplex: 'half',
        } as RequestInit));
        expect(res.status).toBe(500);
        const body = JSON.parse(await res.text()) as { error?: { message?: string } };
        expect(body.error?.message).toContain('simulated R2 putStream outage');
        const settled = await Promise.allSettled(bg1);
        expect(settled.some(r => r.status === 'rejected' && r.reason === cleanupFailure)).toBe(true);
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }
    } finally {
      consoleErrorSpy.mockRestore();
    }

    // Clear the staged row left by the intentionally failing deleteKeys above.
    await db.prepare('DELETE FROM spilled_files').run();

    // 2. `dumpStore.prepareRequestBody` rejecting without cancelling `readable`:
    // must abort `dumpWriter` cleanly instead of deadlocking lockstep writes.
    const rejectDumpStore: typeof dumpStore = Object.assign(Object.create(Object.getPrototypeOf(dumpStore)) as typeof dumpStore, dumpStore, {
      prepareRequestBody: () => Promise.reject(new Error('dump store offline')),
    });
    const consoleErr2 = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withMockedFetch(async () => sseFor({
        responseId: 'resp_dump_reject',
        output: [textMessage('msg_dump_reject', 'Still succeeded')],
      }), async () => {
        const bg2: Promise<unknown>[] = [];
        const env2Base = createTestPipelineEnv({
          auth: {
            apiKey,
            clientSettings: resolveClientSettings({ key: { openaiResponsesRetentionSeconds: 86400 } }),
          },
          repo,
          fileStore: baseFiles,
        });
        const env2 = { ...env2Base, bindings: { ...env2Base.bindings, dumpStore: rejectDumpStore } };
        const app2 = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env2, { bg: bg2 });
        try {
          const res = await app2.fetch(new Request('https://gateway.test/v1/responses', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: chunkedBodyStream(JSON.stringify({ model: 'gpt-test', stream: false, store: false, input: largeUtf8Text }), 4096),
            duplex: 'half',
          } as RequestInit));
          expect(res.status).toBe(200);
          await res.text();
          await Promise.allSettled(bg2);
        } finally {
          initBackgroundSchedulerResolver(_c => trackBackground);
        }
      });
    } finally {
      consoleErr2.mockRestore();
    }
    expect([...liveKeys].filter(key => key.startsWith('responses-items/'))).toEqual([]);
    expect(
      (await db.prepare('SELECT COUNT(*) AS count FROM spilled_files').first<{ count: number }>())?.count,
    ).toBe(0);

    // 3. Empty body ("") vs whitespace-only body ("   ") exact 400 error parity.
    const noDumpKey = makeTestApiKey({ id: 'key_empty_ws', key: 'sk-empty-ws', dumpRetentionSeconds: null });
    await repo.apiKeys.save(noDumpKey);
    const postRaw = async (raw: string) => {
      const bg: Promise<unknown>[] = [];
      const env = createTestPipelineEnv({ auth: { apiKey: noDumpKey }, repo, fileStore: baseFiles });
      const app = mountHttpEntryApp(getCompiledDataPlane().httpRoutes.openaiResponses, env, { bg });
      try {
        const res = await app.fetch(new Request('https://gateway.test/v1/responses', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: chunkedBodyStream(raw, 64),
          duplex: 'half',
        } as RequestInit));
        const text = await res.text();
        await Promise.all(bg);
        return { status: res.status, body: JSON.parse(text) as { error?: { message?: string; code?: string } } };
      } finally {
        initBackgroundSchedulerResolver(_c => trackBackground);
      }
    };

    const emptyRes = await postRaw('');
    expect(emptyRes.status).toBe(400);
    expect(emptyRes.body.error?.message).toBe('OpenAI Responses request body must be a JSON object.');

    const wsRes = await postRaw('   \n\t  ');
    expect(wsRes.status).toBe(400);
    expect(wsRes.body.error?.message).toBe('OpenAI Responses request body must be valid JSON.');
  });
});
