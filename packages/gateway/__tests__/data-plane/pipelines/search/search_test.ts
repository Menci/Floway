import { describe, expect, test, vi } from 'vitest';

import type { WebSearchBackend } from '../../../../src/data-plane/pipelines/common/lib/web-search-types.ts';
import {
  createGatewayServices,
  createLocalWebSearchService,
  type GatewayRequestAuth,
  type GatewayServices,
} from '../../../../src/data-plane/pipelines/common/services.ts';
import { createAlphaSearchHttpPipeline } from '../../../../src/data-plane/pipelines/search/alpha-search/http.ts';
import { createAlphaSearchOperationEntry } from '../../../../src/data-plane/pipelines/search/alpha-search/operation.ts';
import {
  createRepoWebSearchBackendResolver,
  resolveConfiguredWebSearchBackend,
} from '../../../../src/data-plane/pipelines/search/common/lib/backend.ts';
import { parseWebSearchConfigStrict } from '../../../../src/data-plane/pipelines/search/common/lib/config.ts';
import { normalizeDomainList } from '../../../../src/data-plane/pipelines/search/common/lib/domain-normalize.ts';
import { truncateUtf8 } from '../../../../src/data-plane/pipelines/search/common/lib/truncate.ts';
import { localWebSearchFetchPageEntry } from '../../../../src/data-plane/pipelines/search/local-web-search-fetch-page/operation.ts';
import { localWebSearchQueryEntry } from '../../../../src/data-plane/pipelines/search/local-web-search-query/operation.ts';
import { InMemoryRepo } from '../../../repo/memory.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required } from '@floway-dev/pipeline';
import {
  createTestHostScope,
  stubUpstreamModel,
} from '@floway-dev/test-utils';
import {
  OPTIONAL_FLAG_IDS,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type FlagDefaults,
  type UpstreamKind,
  type UpstreamOutcome,
  type UpstreamPlugin,
  type UpstreamRecord,
  type UpstreamRequestEntry,
} from '@floway-dev/upstream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const emptyDefaultFlags = Object.fromEntries(
  OPTIONAL_FLAG_IDS.map(id => [id, false]),
) as FlagDefaults;

const makeUpstreamRecord = (id: string, kind: UpstreamKind): UpstreamRecord => ({
  id,
  kind,
  name: id,
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  config: {},
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 0,
});

const makeAuth = (upstreamIds: readonly string[] | null = null): GatewayRequestAuth => ({
  apiKey: {
    id: 'key_search',
    userId: 1,
    name: 'search-key',
    upstreamIds,
    randomizeUpstreams: false,
    dumpRetentionSeconds: null,
    openaiResponsesRetentionSeconds: 0,
  },
  user: { id: 1, username: 'admin', isAdmin: true },
});

const makeAlphaSearchPlugin = (
  handler: (facts: UpstreamRequestEntry<'alphaSearch'>) => {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'alphaSearch'>;
    readonly usageModelKey?: string;
  },
): UpstreamPlugin => {
  const space = upstreamOperationFacts<'alphaSearch'>();
  const stage = space.defineStage({
    name: 'fake:custom:alpha-search',
    request: { needs: upstreamEntrySlots<'alphaSearch'>() },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'alphaSearch'>>(),
        usageModelKey: optional<string>(),
      },
    },
    execute: async facts => handler(facts),
  });
  return {
    kind: 'custom',
    defaultFlags: emptyDefaultFlags,
    pipelines: {
      alphaSearch: space.compose('fake:custom:alphaSearch', {
        entry: upstreamEntrySlots<'alphaSearch'>(),
        exit: upstreamExitSlots<'alphaSearch'>(),
        stages: [],
        ending: stage,
      }),
    },
    getModels: async () => [],
  };
};

const makeServices = (options: {
  readonly repo: InMemoryRepo;
  readonly plugins?: ReadonlyMap<UpstreamKind, UpstreamPlugin>;
  readonly auth?: GatewayRequestAuth;
  readonly backend?: WebSearchBackend;
}): GatewayServices =>
  createGatewayServices({
    auth: options.auth ?? makeAuth(),
    repo: options.repo,
    runtimeLocation: 'TEST',
    plugins: options.plugins ?? new Map(),
    serverSecret: '00'.repeat(32),
    localWebSearch: options.backend !== undefined
      ? createLocalWebSearchService(async () => ({
          type: 'enabled',
          backend: 'tavily',
          impl: options.backend!,
        }))
      : createLocalWebSearchService(createRepoWebSearchBackendResolver(options.repo)),
  });

describe('local web search entries', () => {
  test('localWebSearchQueryEntry resolves backend from services, records usage, and applies abort-first rule', async () => {
    const repo = new InMemoryRepo();
    const searchFn = vi.fn<WebSearchBackend['search']>(async () => ({
      type: 'ok',
      results: [{
        source: 'https://example.com/docs',
        title: 'Example Docs',
        content: [{ type: 'text', text: 'Hello docs' }],
      }],
    }));
    const backend: WebSearchBackend = {
      search: searchFn,
      fetchPage: async () => ({ type: 'ok', pages: [], failures: [] }),
    };

    const { host, settle, errors } = createTestHostScope();
    const services = makeServices({ repo, backend });

    const call = host.run(localWebSearchQueryEntry, {
      request: { query: 'floway' },
    }, { services });
    const answer = await call;

    expect(Object.keys(answer)).toEqual(['result']);
    expect(answer.result).toEqual({
      type: 'ok',
      results: [{
        source: 'https://example.com/docs',
        title: 'Example Docs',
        content: [{ type: 'text', text: 'Hello docs' }],
      }],
    });
    host.discard(call);

    // Pre-aborted call returns error result (no kind:'abort' arm) without hitting backend or recording usage.
    const abortScope = createTestHostScope();
    abortScope.abort('cancelled');
    const abortedCall = abortScope.host.run(localWebSearchQueryEntry, {
      request: { query: 'should-not-run' },
    }, { services });
    const abortedAnswer = await abortedCall;
    expect(abortedAnswer.result).toEqual({
      type: 'error',
      errorCode: 'unavailable',
      message: 'Request aborted.',
    });
    expect(searchFn).toHaveBeenCalledTimes(1);
    abortScope.host.discard(abortedCall);
    abortScope.host.close();

    host.close();
    await settle();
    await abortScope.settle();
    expect(errors).toEqual([]);
    expect(abortScope.errors).toEqual([]);

    const usageRows = await repo.webSearchUsage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({ backend: 'tavily', keyId: 'key_search', action: 'search', requests: 1 });
  });

  test('localWebSearchFetchPageEntry caches fetched pages (including redirects) and bills uncached URLs only', async () => {
    const repo = new InMemoryRepo();
    const fetchPageFn = vi.fn<WebSearchBackend['fetchPage']>(async () => ({
      type: 'ok',
      pages: [{
        url: 'https://example.com/final-url',
        title: 'Final Page',
        content: 'Page body text',
        truncated: false,
        fullContentBytes: 14,
      }],
      failures: [],
    }));
    const backend: WebSearchBackend = {
      search: async () => ({ type: 'ok', results: [] }),
      fetchPage: fetchPageFn,
    };

    const { host, settle, errors } = createTestHostScope();
    const services = makeServices({ repo, backend });

    const firstCall = host.run(localWebSearchFetchPageEntry, {
      request: { urls: ['https://example.com/start'] },
    }, { services });
    const first = await firstCall;
    expect(first.result.type).toBe('ok');
    host.discard(firstCall);

    // Second fetch for the same requested URL hits shared pageCache with zero backend calls.
    const secondCall = host.run(localWebSearchFetchPageEntry, {
      request: { urls: ['https://example.com/start'] },
    }, { services });
    const second = await secondCall;
    expect(second.result).toEqual({
      type: 'ok',
      pages: [{
        url: 'https://example.com/final-url',
        title: 'Final Page',
        content: 'Page body text',
        truncated: false,
        fullContentBytes: 14,
      }],
      failures: [],
    });
    expect(fetchPageFn).toHaveBeenCalledTimes(1);
    host.discard(secondCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);

    const usageRows = await repo.webSearchUsage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]).toMatchObject({ backend: 'tavily', action: 'fetch_page', requests: 1 });
  });
});

describe('alphaSearch pipelines', () => {
  test('operation entry resolves candidate, strips caller model, enforces ACL, and writes no billable usage', async () => {
    const repo = new InMemoryRepo();
    await repo.upstreams.insertAtEnd({
      upstream: makeUpstreamRecord('up_alpha', 'custom'),
      modelsWrite: {
        models: [{
          source: 'auto',
          model: stubUpstreamModel({
            id: 'gpt-5',
            upstreamModelId: 'gpt-5',
            kind: 'chat',
            endpoints: { openaiResponses: {} },
          }),
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });

    const seenPayloads: unknown[] = [];
    const plugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAlphaSearchPlugin(facts => {
        seenPayloads.push(facts.payload);
        return {
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: { kind: 'result', value: { encrypted_output: null, output: 'upstream search result' } },
          usageModelKey: 'ignored-because-non-billable',
        };
      })],
    ]);

    const opEntry = createAlphaSearchOperationEntry(plugins);
    const { host, settle, errors } = createTestHostScope();

    const okCall = host.run(opEntry, {
      'http.headers': [['x-codex-turn-metadata', '{"turn":1}']],
      requestedModel: 'gpt-5',
      upstreamId: 'up_alpha',
      payload: { model: 'caller-model', id: 'sess_1', commands: { search_query: [{ q: 'hi' }] } },
    }, { services: makeServices({ repo, plugins }) });
    const okAnswer = await okCall;

    expect(Object.keys(okAnswer).sort()).toEqual(['http', 'outcome']);
    expect(okAnswer.outcome).toEqual({
      kind: 'result',
      value: { encrypted_output: null, output: 'upstream search result' },
    });
    expect(seenPayloads[0]).not.toHaveProperty('model');
    host.discard(okCall);

    // Restricted API key that cannot access `up_alpha` receives local 404.
    const deniedCall = host.run(opEntry, {
      'http.headers': [],
      requestedModel: 'gpt-5',
      upstreamId: 'up_alpha',
      payload: { id: 'sess_2' },
    }, { services: makeServices({ repo, plugins, auth: makeAuth(['up_other']) }) });
    const deniedAnswer = await deniedCall;
    expect(deniedAnswer.outcome).toMatchObject({
      kind: 'error',
      error: { source: 'local', status: 404 },
    });
    host.discard(deniedCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);
    expect(await repo.usage.listAll()).toEqual([]);
  });

  test('HTTP pipeline executes local search/open/find via sub-requests and passthrough mode when enabled', async () => {
    const repo = new InMemoryRepo();
    const backend: WebSearchBackend = {
      search: async req => ({
        type: 'ok',
        results: [{
          source: 'https://docs.example.com/guide',
          title: 'Guide',
          content: [{ type: 'text', text: `Snippet for ${req.query}` }],
        }],
      }),
      fetchPage: async () => ({
        type: 'ok',
        pages: [{
          url: 'https://docs.example.com/guide',
          title: 'Guide',
          content: 'Welcome to the Floway pipeline architecture guide.',
          truncated: false,
          fullContentBytes: 50,
        }],
        failures: [],
      }),
    };

    const plugins = new Map<UpstreamKind, UpstreamPlugin>();
    const entry = asEntry(createAlphaSearchHttpPipeline(plugins));
    const { host, settle, errors } = createTestHostScope();

    const localCall = host.run(entry, {
      'http.url': 'https://gateway.local/v1/alpha/search',
      'http.method': 'POST',
      'http.headers': [['content-type', 'application/json']],
      'http.body': encoder.encode(JSON.stringify({
        commands: {
          search_query: [{ q: 'floway' }],
          open: [{ ref_id: 'https://docs.example.com/guide' }],
          find: [{ ref_id: 'https://docs.example.com/guide', pattern: 'architecture' }],
        },
      })),
      'serve.startedAt': 100,
    }, { services: makeServices({ repo, plugins, backend }) });
    const localAnswer = await localCall;

    expect(localAnswer.http?.status).toBe(200);
    const parsed = JSON.parse(decoder.decode(localAnswer.http?.body as Uint8Array)) as {
      encrypted_output: null;
      output: string;
    };
    expect(parsed.encrypted_output).toBeNull();
    expect(parsed.output).toContain('Snippet for floway');
    expect(parsed.output).toContain('Welcome to the Floway pipeline architecture guide.');
    expect(parsed.output).toContain('1 match for pattern: `architecture`');
    host.discard(localCall);

    // Passthrough mode routes through the configured upstream and forwards x-codex-turn-metadata.
    await repo.upstreams.insertAtEnd({
      upstream: makeUpstreamRecord('up_pt', 'custom'),
      modelsWrite: {
        models: [{
          source: 'auto',
          model: stubUpstreamModel({ id: 'gpt-5', upstreamModelId: 'gpt-5', kind: 'chat', endpoints: { openaiResponses: {} } }),
        }],
        cacheAction: { kind: 'set-fresh', revision: 1, fetchedAt: Date.now() },
      },
    });
    await repo.webSearchConfig.save({
      backend: 'disabled',
      tavily: { apiKey: '' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: true, upstreamId: 'up_pt', model: 'gpt-5' },
    });

    const seenHeaders: unknown[] = [];
    const ptPlugins = new Map<UpstreamKind, UpstreamPlugin>([
      ['custom', makeAlphaSearchPlugin(facts => {
        seenHeaders.push(facts['http.headers']);
        return {
          http: { status: 200, headers: [], body: null, startedAt: 10 },
          outcome: { kind: 'result', value: { encrypted_output: 'enc', output: 'from upstream' } },
        };
      })],
    ]);

    const ptEntry = asEntry(createAlphaSearchHttpPipeline(ptPlugins));
    const ptCall = host.run(ptEntry, {
      'http.url': 'https://gateway.local/v1/alpha/search',
      'http.method': 'POST',
      'http.headers': [
        ['content-type', 'application/json'],
        ['x-codex-turn-metadata', '{"turn":"abc"}'],
        ['x-unrelated', 'dropped'],
      ],
      'http.body': encoder.encode(JSON.stringify({ id: 's1', commands: { search_query: [{ q: 'pt' }] } })),
      'serve.startedAt': 100,
    }, { services: makeServices({ repo, plugins: ptPlugins }) });
    const ptAnswer = await ptCall;

    expect(ptAnswer.http?.status).toBe(200);
    expect(JSON.parse(decoder.decode(ptAnswer.http?.body as Uint8Array))).toEqual({
      encrypted_output: 'enc',
      output: 'from upstream',
    });
    expect(seenHeaders[0]).toEqual([['x-codex-turn-metadata', '{"turn":"abc"}']]);
    host.discard(ptCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  test('shared web search helpers validate config, normalize domains, and truncate UTF-8 cleanly', () => {
    expect(normalizeDomainList([' Example.COM ', 'bad host', 'sub.example.org'])).toEqual([
      'example.com',
      'sub.example.org',
    ]);
    expect(truncateUtf8('hello 👋 world', 8)).toEqual({
      content: 'hello ',
      truncated: true,
      fullContentBytes: 16,
    });
    const parsed = parseWebSearchConfigStrict({
      backend: 'tavily',
      tavily: { apiKey: '  tvly-key  ' },
      microsoftWebIq: { apiKey: '' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    });
    expect(resolveConfiguredWebSearchBackend(parsed).type).toBe('enabled');
  });
});
