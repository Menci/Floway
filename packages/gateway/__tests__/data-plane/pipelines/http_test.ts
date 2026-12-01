import { afterEach, describe, expect, test } from 'vitest';

import {
  DATA_PLANE_HTTP_ROUTES,
  matchDataPlaneHttpRoute,
  type DataPlaneHttpTarget,
} from '../../../src/data-plane/http/routes.ts';
import type { GatewayHttpRequestFacts } from '../../../src/data-plane/pipelines/common/facts.ts';
import {
  getGatewayEntries,
  initUpstreamPlugins,
} from '../../../src/data-plane/pipelines/common/lib/plugins.ts';
import { createGatewayServices } from '../../../src/data-plane/pipelines/common/services.ts';
import { assembleGatewayEntries } from '../../../src/data-plane/pipelines/http.ts';
import { initRepo } from '../../../src/repo/index.ts';
import type { ApiKey, User } from '../../../src/repo/types.ts';
import { InMemoryRepo } from '../../repo/memory.ts';
import { createAllUpstreamPlugins } from '../../test-utils/plugins.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { createHostScope, optional, required } from '@floway-dev/pipeline';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamPlugin,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';
import { customPlugin } from '@floway-dev/upstream-custom';

const decoder = new TextDecoder();
const encoder = new TextEncoder();

const testApiKey = (): ApiKey => ({
  id: 'key_http_assembly_test',
  userId: 1,
  name: 'Assembly test key',
  key: 'sk-test-secret-key',
  serverSecret: '11'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  upstreamIds: null,
  randomizeUpstreams: false,
  deletedAt: null,
  dumpRetentionSeconds: null,
  openaiResponsesRetentionSeconds: 0,
});

const testUser = (): User => ({
  id: 1,
  username: 'admin',
  passwordHash: null,
  isAdmin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
});

afterEach(() => {
  initUpstreamPlugins(createAllUpstreamPlugins());
});

describe('assembleGatewayEntries and unified httpEntry', () => {
  test('assembles and validates all six checked entries for the full plugin set and empty plugins', () => {
    const full = assembleGatewayEntries(createAllUpstreamPlugins());
    expect(Object.keys(full).toSorted()).toEqual([
      'alphaSearchOperation',
      'httpEntry',
      'localWebSearchOperation',
      'openaiImagesEditsOperation',
      'openaiImagesGenerationsOperation',
      'openaiResponsesWebSocketEntry',
    ]);
    expect(Object.isFrozen(full)).toBe(true);
    expect(full.httpEntry.name).toBe('gateway.http');
    expect(full.openaiResponsesWebSocketEntry.name).toBe('openaiResponses.websocket');

    const empty = assembleGatewayEntries([]);
    expect(empty.httpEntry.name).toBe('gateway.http');
    expect(empty.openaiResponsesWebSocketEntry.name).toBe('openaiResponses.websocket');
  });

  test('rejects duplicate plugin kinds during assembly and initUpstreamPlugins', () => {
    expect(() => assembleGatewayEntries([customPlugin, customPlugin])).toThrow(
      'Duplicate upstream plugin kind "custom"',
    );
    expect(() => initUpstreamPlugins([customPlugin, customPlugin])).toThrow(
      'Duplicate upstream plugin kind "custom"',
    );
  });

  test('initUpstreamPlugins caches assembled entries for getGatewayEntries', () => {
    const plugins = createAllUpstreamPlugins();
    initUpstreamPlugins(plugins);
    const entries = getGatewayEntries();
    expect(entries.httpEntry.name).toBe('gateway.http');
    expect(entries.openaiResponsesWebSocketEntry.name).toBe('openaiResponses.websocket');
  });

  test('httpEntry enforces checkEntry on unknown extra keys', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const entries = assembleGatewayEntries([]);
    const services = createGatewayServices({
      repo,
      apiKey: testApiKey(),
      subject: testUser(),
      runtimeLocation: 'LOCAL',
    });
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const badFacts = {
      'http.url': 'https://gateway.test/v1/chat/completions',
      'http.method': 'POST',
      'http.headers': [],
      'http.body': encoder.encode('{}'),
      'serve.startedAt': Date.now(),
      undeclaredExtraKey: 'should-fail',
    } as unknown as GatewayHttpRequestFacts;

    await expect(host.run(entries.httpEntry, badFacts, { services })).rejects.toThrow('undeclaredExtraKey');
    host.close();
  });

  test('httpEntry strips Floway authentication headers before invoking the matched provider pipeline', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const apiKey = testApiKey();
    const subject = testUser();
    const observedHeaders: HttpHeaders[] = [];

    const space = upstreamFactsFor<'openaiEmbeddings'>();
    const captureStage = space.defineStage({
      name: 'test.capture-embeddings-headers',
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
        },
      },
      return: {
        provides: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
          usageModelKey: optional<string>(),
        },
      },
      async execute(facts) {
        observedHeaders.push(facts['http.headers']);
        return {
          http: { status: 200, statusText: 'OK', headers: [['content-type', 'application/json']], body: null },
          outcome: { kind: 'result', result: { object: 'list', data: [], model: facts.model.id } },
        };
      },
    });
    const embeddingsPipeline = space.compose('test.embeddings', {
      entry: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        payload: required<UpstreamPayload<'openaiEmbeddings'>>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiEmbeddings'>>(),
        usageModelKey: optional<string>(),
      },
      stages: [],
      ending: captureStage,
    });
    const probePlugin: UpstreamPlugin = {
      ...customPlugin,
      pipelines: { openaiEmbeddings: embeddingsPipeline },
    };

    await repo.upstreams.insert({
      upstream: {
        id: 'up_custom',
        kind: 'custom',
        name: 'Custom',
        config: { baseUrl: 'https://custom.test', ingressHeadersRules: [], apiKey: 'sk-up', endpoints: { openaiEmbeddings: {} } },
        state: null,
        proxyFallbackList: [],
        flagOverrides: {},
        modelPrefix: null,
        hue: 200,
        enabled: true,
        usageRefreshIntervalMinutes: 0,
        sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        disabledPublicModelIds: [],
      },
      modelsWrite: {
        models: [{
          source: 'manual',
          model: {
            id: 'text-embedding-3-small',
            upstreamModelId: 'text-embedding-3-small',
            kind: 'embedding',
            display_name: 'text-embedding-3-small',
            limits: {},
            opaqueBlobCompatibilityScope: { bindToUpstream: true },
            endpoints: { openaiEmbeddings: {} },
            enabledFlags: new Set(),
          },
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const entries = assembleGatewayEntries([probePlugin]);
    const services = createGatewayServices({
      repo,
      apiKey,
      subject,
      runtimeLocation: 'LOCAL',
    });
    const waitTasks: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { waitTasks.push(work); },
    });

    const call = host.run(entries.httpEntry, {
      'http.url': 'https://gateway.test/v1/embeddings',
      'http.method': 'POST',
      'http.headers': [
        ['authorization', 'Bearer sk-client-secret'],
        ['x-api-key', 'sk-client-secret'],
        ['x-goog-api-key', 'sk-client-secret'],
        ['x-floway-session', 'sess_secret'],
        ['cookie', 'floway=secret'],
        ['content-type', 'application/json'],
        ['x-client-trace', 'trace-123'],
      ],
      'http.body': encoder.encode(JSON.stringify({ model: 'text-embedding-3-small', input: 'hello' })),
      'serve.startedAt': Date.now(),
    }, { services });

    const answer = await call;
    expect(answer.http?.status).toBe(200);
    expect(observedHeaders).toHaveLength(1);
    const names = observedHeaders[0]!.map(([name]) => name.toLowerCase());
    expect(names).toEqual(['content-type', 'x-client-trace']);

    host.discard(call);
    host.close();
    await Promise.all(waitTasks);
  });

  test('routes every one of the 19 static HTTP targets including Codex paths and Gemini countTokens', () => {
    const cases: ReadonlyArray<readonly [method: string, url: string, expected: DataPlaneHttpTarget]> = [
      ['POST', 'https://gateway.test/v1/chat/completions', 'openaiChatCompletions'],
      ['POST', 'https://gateway.test/chat/completions', 'openaiChatCompletions'],
      ['POST', 'https://gateway.test/v1/responses', 'openaiResponses'],
      ['POST', 'https://gateway.test/responses', 'openaiResponses'],
      ['POST', 'https://gateway.test/azure-api.codex/responses', 'openaiResponses'],
      ['POST', 'https://gateway.test/v1/responses/compact', 'openaiResponsesCompact'],
      ['POST', 'https://gateway.test/responses/compact', 'openaiResponsesCompact'],
      ['POST', 'https://gateway.test/azure-api.codex/responses/compact', 'openaiResponsesCompact'],
      ['POST', 'https://gateway.test/v1/messages', 'anthropicMessages'],
      ['POST', 'https://gateway.test/messages', 'anthropicMessages'],
      ['POST', 'https://gateway.test/v1/messages/count_tokens', 'anthropicMessagesCountTokens'],
      ['POST', 'https://gateway.test/messages/count_tokens', 'anthropicMessagesCountTokens'],
      ['POST', 'https://gateway.test/v1/models/gemini-2.5-pro:generateContent', 'geminiGenerateContent'],
      ['POST', 'https://gateway.test/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse', 'geminiGenerateContent'],
      ['POST', 'https://gateway.test/v1beta/models/gemini-2.5-pro:unknownAction', 'geminiGenerateContent'],
      ['POST', 'https://gateway.test/v1/models/gemini-2.5-pro:countTokens', 'geminiGenerateContentCountTokens'],
      ['POST', 'https://gateway.test/v1beta/models/models%2Fgemini-2.5-pro%3AcountTokens', 'geminiGenerateContentCountTokens'],
      ['POST', 'https://gateway.test/v1/completions', 'openaiCompletions'],
      ['POST', 'https://gateway.test/completions', 'openaiCompletions'],
      ['POST', 'https://gateway.test/v1/embeddings', 'openaiEmbeddings'],
      ['POST', 'https://gateway.test/embeddings', 'openaiEmbeddings'],
      ['POST', 'https://gateway.test/v1/images/generations', 'openaiImagesGenerations'],
      ['POST', 'https://gateway.test/images/generations', 'openaiImagesGenerations'],
      ['POST', 'https://gateway.test/azure-api.codex/images/generations', 'openaiImagesGenerations'],
      ['POST', 'https://gateway.test/v1/images/edits', 'openaiImagesEdits'],
      ['POST', 'https://gateway.test/images/edits', 'openaiImagesEdits'],
      ['POST', 'https://gateway.test/azure-api.codex/images/edits', 'openaiImagesEdits'],
      ['POST', 'https://gateway.test/v1/audio/transcriptions', 'openaiAudioTranscriptions'],
      ['POST', 'https://gateway.test/v1/rerank', 'cohereV1Rerank'],
      ['POST', 'https://gateway.test/v2/rerank', 'cohereV2Rerank'],
      ['POST', 'https://gateway.test/jina/v1/rerank', 'jinaV1Rerank'],
      ['POST', 'https://gateway.test/voyage/v1/rerank', 'voyageV1Rerank'],
      ['POST', 'https://gateway.test/v1/systemone', 'typesafeSystemOne'],
      ['POST', 'https://gateway.test/v1/decisions', 'openAiDecisions'],
      ['POST', 'https://gateway.test/alpha/search', 'alphaSearch'],
      ['POST', 'https://gateway.test/v1/alpha/search', 'alphaSearch'],
      ['POST', 'https://gateway.test/azure-api.codex/alpha/search', 'alphaSearch'],
    ];

    const coveredTargets = new Set<DataPlaneHttpTarget>();
    for (const [method, url, expected] of cases) {
      const matched = matchDataPlaneHttpRoute(method, url);
      expect(matched?.target, `${method} ${url}`).toBe(expected);
      coveredTargets.add(expected);
    }
    expect(coveredTargets.size).toBe(19);
    expect(DATA_PLANE_HTTP_ROUTES).toHaveLength(19);

    expect(matchDataPlaneHttpRoute('GET', 'https://gateway.test/v1/responses')).toBeUndefined();
    expect(matchDataPlaneHttpRoute('GET', 'https://gateway.test/v1/models')).toBeUndefined();
    expect(matchDataPlaneHttpRoute('POST', 'https://gateway.test/v1/audio/speech')).toBeUndefined();
  });

  test('httpDispatch throws loudly on unmatched routes and dispatches unknown Gemini actions to Gemini 404 parser', async () => {
    const repo = new InMemoryRepo();
    initRepo(repo);
    const entries = assembleGatewayEntries([]);
    const services = createGatewayServices({
      repo,
      apiKey: testApiKey(),
      subject: testUser(),
      runtimeLocation: 'LOCAL',
    });

    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    await expect(host1.run(entries.httpEntry, {
      'http.url': 'https://gateway.test/v1/audio/speech',
      'http.method': 'POST',
      'http.headers': [],
      'http.body': null,
      'serve.startedAt': Date.now(),
    }, { services })).rejects.toThrow('No data-plane HTTP pipeline route matches POST');
    host1.close();

    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call2 = host2.run(entries.httpEntry, {
      'http.url': 'https://gateway.test/v1beta/models/gemini-2.5-pro:bogusAction',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode('{}'),
      'serve.startedAt': Date.now(),
    }, { services });
    const answer2 = await call2;
    expect(answer2.http?.status).toBe(404);
    const parsed = JSON.parse(decoder.decode(answer2.http!.body as Uint8Array)) as { error: { code: number; status: string; message: string } };
    expect(parsed.error.code).toBe(404);
    expect(parsed.error.status).toBe('NOT_FOUND');
    expect(parsed.error.message).toContain('bogusAction');
    host2.discard(call2);
    host2.close();
  });
});
