import { describe, expect, it } from 'vitest';

import {
  serializeBufferedHttpResponseBody,
  type CompiledGatewayHttpRoute,
  type GatewayServices,
  type InboundHttpRequestBody,
} from '../../../../src/pipelines/common/index.ts';
import { getCompiledDataPlane } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  rawHttpBodyFromInboundBody,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import type { InMemoryRepo } from '@floway-dev/gateway-repo/testing';
import { saveUpstreamForTest, tokenCountsFromUsage } from '@floway-dev/gateway-repo/testing';
import { HttpTransportError } from '@floway-dev/http';
import {
  createHostScope,
  createStream,
  err,
  ok,
  type HttpHeaders,
  type LogEntry,
  type Result,
} from '@floway-dev/pipeline';
import { serializeSseFrame } from '@floway-dev/protocols/common';
import type {
  OpenAICompletionsPayload,
  OpenAICompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-completions';
import {
  operationOk,
  type OperationStreamError,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { stubUpstreamOptions } from '@floway-dev/upstream/testing';

const textDecoder = new TextDecoder();

const makeUpstreamRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_cmpl_1',
  kind: 'custom',
  name: 'Completions Test Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  config: {},
  state: null,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [{ id: 'direct_fetch' }],
  modelPrefix: null,
  hue: 40,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

const seedUpstream = async (
  repo: InMemoryRepo,
  record: UpstreamRecord,
  models: readonly ReturnType<typeof makeTestUpstreamModel>[],
): Promise<void> => {
  await saveUpstreamForTest(repo.upstreams, record);
  const stored = (await repo.upstreams.getById(record.id))!;
  await repo.upstreams.publishModelsRefresh({
    id: record.id,
    version: stored.version,
    revision: MODEL_CATALOG_REVISION,
    fetchedAt: Date.now(),
    models: models.map(model => ({ source: 'auto' as const, model })),
  });
};

const runHttpEntry = async (
  compiled: CompiledGatewayHttpRoute,
  services: GatewayServices,
  request: {
    readonly headers?: HttpHeaders;
    readonly body: InboundHttpRequestBody;
  },
  options: { readonly logs?: LogEntry[] } = {},
) => {
  const bg: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: p => { bg.push(p); },
    ...(options.logs !== undefined ? { onLog: logEntry => { options.logs!.push(logEntry); } } : {}),
  });
  const call = host.run(compiled.entry, {
    'inbound.http.url': 'http://localhost/v1/completions',
    'inbound.http.method': 'POST',
    'inbound.http.headers': request.headers ?? [['content-type', 'application/json']],
    'inbound.http.raw': rawHttpBodyFromInboundBody(host, request.body),
  }, services);

  const res = await call;
  let bodyText: string;
  const { head, body } = res['inbound.http.response'];
  if (body.kind === 'sse') {
    const parts: string[] = [];
    for await (const item of host.open(body.stream)) {
      if (item.ok) parts.push(serializeSseFrame(item.value));
    }
    bodyText = parts.join('');
  } else if (body.kind === 'bytes-stream') {
    throw new Error('Unexpected bytes-stream response');
  } else {
    const serialized = serializeBufferedHttpResponseBody(body);
    bodyText = serialized === null ? '' : textDecoder.decode(serialized);
  }
  host.cancel(call);
  host.close();
  await Promise.allSettled(bg);
  return {
    status: head.status,
    headers: head.headers,
    bodyText,
  };
};

describe('completions/openai-completions flat pipeline', () => {
  it('validates requests (400), handles missing/unsupported models (404/400), and serves non-streaming JSON with billing & text_completion perf', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'davinci-002', endpoints: { openaiCompletions: {} } }),
      makeTestUpstreamModel({ id: 'chat-only', endpoints: { openaiChatCompletions: {} } }),
    ]);

    await withUpstreamHandlers({
      custom: {
        openaiCompletions: async () => ({
          response: operationOk({ status: 200, headers: [['x-cmpl', 'yes']] }, {
            id: 'cmpl_json_1',
            object: 'text_completion',
            created: 1,
            model: 'davinci-002',
            choices: [{ index: 0, text: 'hello world', finish_reason: 'stop' }],
            usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13, prompt_tokens_details: { cached_tokens: 4 } },
          }),
        }),
      },
    }, async () => {
      const invalidJson = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'invalid-json' },
      });
      expect(invalidJson.status).toBe(400);

      const missingModel = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'does-not-exist', prompt: 'hi' } },
      });
      expect(missingModel.status).toBe(404);

      const unsupported = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'chat-only', prompt: 'hi' } },
      });
      expect(unsupported.status).toBe(400);

      const okRes = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'davinci-002', prompt: 'hi' } },
      });
      expect(okRes.status).toBe(200);
      const parsedOk = JSON.parse(okRes.bodyText) as { id: string; model: string; object: string };
      expect(parsedOk.id).toMatch(/^cmpl-[0-9a-f]{32}$/);
      expect(parsedOk.id).not.toBe('cmpl_json_1');
      expect(parsedOk).toMatchObject({ object: 'text_completion', model: 'davinci-002' });
    });

    const usage = await env.repo.usage.listAll();
    expect(usage).toHaveLength(1);
    expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 6, input_cache_read: 4, output: 3 });

    const perf = await env.repo.performance.listAll();
    expect(perf).toHaveLength(1);
    expect(perf[0]?.operation).toBe('text_completion');
    expect(perf[0]?.errorsNoOutput).toBe(0);
  });

  it('forces include_usage upstream on streaming SSE, strips unrequested usage chunk while keeping dump frames, and tracks service_tier across chunks', async () => {
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/completions', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({ repo: baseEnv.repo, dump });
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({ id: 'davinci-002', endpoints: { openaiCompletions: {} } }),
    ]);

    const observedPayloads: OpenAICompletionsPayload[] = [];
    await withUpstreamHandlers({
      custom: {
        openaiCompletions: async (req, scope) => {
          observedPayloads.push(req.payload);
          const stream = createStream<Result<OpenAICompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'cmpl_sse_1',
              object: 'text_completion' as const,
              created: 1,
              model: 'davinci-002',
              service_tier: 'priority',
              choices: [{ index: 0, text: 'hello' }],
            } as OpenAICompletionsStreamEventEx);
            yield ok({
              id: 'cmpl_sse_1',
              object: 'text_completion' as const,
              created: 1,
              model: 'davinci-002',
              choices: [{ index: 0, text: ' world', finish_reason: 'stop' }],
            });
            yield ok({
              id: 'cmpl_sse_1',
              object: 'text_completion' as const,
              created: 1,
              model: 'davinci-002',
              choices: [],
              usage: { prompt_tokens: 7, completion_tokens: 2, total_tokens: 9 },
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      // Client omits stream_options.include_usage -> stripped from client SSE, preserved in dump & billing.
      const res = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'davinci-002', prompt: 'hi', stream: true } },
      });
      expect(res.status).toBe(200);
      expect('model' in (observedPayloads[0] ?? {})).toBe(false);
      expect((observedPayloads[0]?.stream_options as { include_usage?: boolean }).include_usage).toBe(true);
      expect(res.bodyText).toContain('hello');
      expect(res.bodyText).not.toContain('"usage"');
      expect(res.bodyText).toContain('data: [DONE]');
      const firstSseIds = res.bodyText
        .split('\n\n')
        .filter(block => block.startsWith('data: ') && block !== 'data: [DONE]')
        .map(block => (JSON.parse(block.slice('data: '.length)) as { id: string }).id);
      expect(firstSseIds).toHaveLength(2);
      expect(firstSseIds[0]).toMatch(/^cmpl-[0-9a-f]{32}$/);
      expect(firstSseIds[0]).not.toBe('cmpl_sse_1');
      expect(new Set(firstSseIds).size).toBe(1);

      await dump.writeCaptured({
        status: 200,
        headers: [['content-type', 'text/event-stream']],
        rawCaptured: true,
        bytes: new Uint8Array(),
        payloadBytes: 0,
        streamError: null,
      });

      const usage = await env.repo.usage.listAll();
      expect(usage).toHaveLength(1);
      expect(tokenCountsFromUsage(usage[0]!)).toEqual({ input: 7, output: 2 });

      expect(baseEnv.dumpStubs.stored).toHaveLength(1);
      const storedBody = baseEnv.dumpStubs.stored[0]!.record.response.body;
      expect(storedBody.type).toBe('stream');
      if (storedBody.type === 'stream') {
        // Usage frame is retained in the dump even though stripped from client wire.
        const eventFrames = storedBody.events.flatMap(e => (e.frame.type === 'event' ? [e.frame.event] : []));
        expect(eventFrames.some(event => 'usage' in (event as Record<string, unknown>))).toBe(true);
        expect(eventFrames.every(event => (event as { id?: string }).id === firstSseIds[0])).toBe(true);
      }

      // Client opts in -> usage chunk is forwarded with a distinct downstream response id.
      const optedInEnv = createTestPipelineEnv({ repo: baseEnv.repo });
      const withUsage = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, optedInEnv.services, {
        body: { kind: 'json', value: { model: 'davinci-002', prompt: 'hi', stream: true, stream_options: { include_usage: true } } },
      });
      expect(withUsage.bodyText).toContain('"prompt_tokens":7');
      const secondSseIds = withUsage.bodyText
        .split('\n\n')
        .filter(block => block.startsWith('data: ') && block !== 'data: [DONE]')
        .map(block => (JSON.parse(block.slice('data: '.length)) as { id: string }).id);
      expect(secondSseIds).toHaveLength(3);
      expect(secondSseIds[0]).toMatch(/^cmpl-[0-9a-f]{32}$/);
      expect(new Set(secondSseIds).size).toBe(1);
      expect(secondSseIds[0]).not.toBe(firstSseIds[0]);
    });
  });

  it('enforces foldsExclusiveCacheTokens fail-loud RangeError on both JSON and SSE paths and handles stream Err/error events', async () => {
    const env = createTestPipelineEnv();
    await seedUpstream(env.repo, makeUpstreamRecord(), [
      makeTestUpstreamModel({
        id: 'davinci-exclusive',
        endpoints: { openaiCompletions: {} },
        options: stubUpstreamOptions({ usageCachedTokensAccounting: 'exclusive' }),
      }),
    ]);

    let mode: 'json-bad-flag' | 'sse-bad-flag' | 'sse-incomplete' | 'sse-native-error' = 'json-bad-flag';
    await withUpstreamHandlers({
      custom: {
        openaiCompletions: async (_req, scope) => {
          if (mode === 'json-bad-flag') {
            return {
              response: operationOk({ status: 200, headers: [] }, {
                id: 'cmpl_bad',
                object: 'text_completion',
                created: 1,
                model: 'davinci-exclusive',
                choices: [{ index: 0, text: 'ok', finish_reason: 'stop' }],
                usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_tokens_details: { cached_tokens: 20 } },
              }),
            };
          }
          const stream = createStream<Result<OpenAICompletionsStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
            yield ok({
              id: 'cmpl_s',
              object: 'text_completion' as const,
              created: 1,
              model: 'davinci-exclusive',
              choices: [{ index: 0, text: 'part' }],
            });
            if (mode === 'sse-incomplete') {
              yield err({ kind: 'incomplete', message: 'OpenAI Completions stream ended without a [DONE] sentinel.' });
              return;
            }
            if (mode === 'sse-native-error') {
              yield ok({ error: { code: 'vendor_failure', message: 'upstream failed' } });
              return;
            }
            yield ok({
              id: 'cmpl_s',
              object: 'text_completion' as const,
              created: 1,
              model: 'davinci-exclusive',
              choices: [],
              usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_tokens_details: { cached_tokens: 20 } },
            });
          })());
          return {
            response: operationOk({ status: 200, headers: [] }, stream),
          };
        },
      },
    }, async () => {
      // Non-streaming: RangeError propagates out of computeUsage synchronously.
      await expect(runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi' } },
      })).rejects.toThrow(RangeError);

      // Streaming: RangeError in finish() panics stream -> caught by encode-protocol-response, logged, SSE error emitted.
      mode = 'sse-bad-flag';
      const logs: LogEntry[] = [];
      const ssePanic = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi', stream: true } },
      }, { logs });
      expect(ssePanic.status).toBe(200);
      expect(ssePanic.bodyText).toContain('usageCachedTokensAccounting is set to exclusive');
      expect(logs.some(entry => entry.level === 'error')).toBe(true);

      // Premature EOF Err -> emits OpenAI SSE error frame without [DONE].
      mode = 'sse-incomplete';
      const incomplete = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi', stream: true } },
      });
      expect(incomplete.bodyText).toContain('without a [DONE] sentinel');
      expect(incomplete.bodyText).not.toContain('data: [DONE]');

      // Native in-band error event -> forwarded verbatim without [DONE].
      mode = 'sse-native-error';
      const nativeErr = await runHttpEntry(getCompiledDataPlane().httpRoutes.openaiCompletions, env.services, {
        body: { kind: 'json', value: { model: 'davinci-exclusive', prompt: 'hi', stream: true } },
      });
      expect(nativeErr.bodyText).toContain('"vendor_failure"');
      expect(nativeErr.bodyText).not.toContain('data: [DONE]');

      const panicResp = getCompiledDataPlane().httpRoutes.openaiCompletions.renderHostError({ kind: 'panic', error: new Error('completions panic') })['inbound.http.response'];
      expect(panicResp.head.status).toBe(500);
      const transportPanicResp = getCompiledDataPlane().httpRoutes.openaiCompletions.renderHostError({ kind: 'panic', error: new HttpTransportError(new Error('reset')) })['inbound.http.response'];
      expect(transportPanicResp.head.status).toBe(502);
    });
  });
});
