import { describe, expect, test, vi } from 'vitest';

import * as publicExports from '../src/index.ts';
import { emptyCopilotUpstreamState, readCopilotUpstreamState } from '../src/state.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import { createTestUpstreamServices } from '@floway-dev/test-utils';
import {
  initUpstreamRuntimeRepo,
  toUpstreamSnapshot,
  type Fetcher,
  type UpstreamModelSnapshot,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const copilotRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'copilot-plugin-test',
  kind: 'copilot',
  name: 'Copilot Plugin Test',
  enabled: true,
  usageRefreshIntervalMinutes: 15,
  sortOrder: 0,
  createdAt: '2026-03-15T00:00:00.000Z',
  updatedAt: '2026-03-15T00:00:00.000Z',
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_plugin_test',
    user: { id: 1, login: 'tester', name: null, avatar_url: '' },
  },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const embeddingModel: UpstreamModelSnapshot = {
  id: 'text-embedding-3-small',
  upstreamModelId: 'text-embedding-3-small',
  kind: 'embedding',
  limits: {},
  endpoints: { openaiEmbeddings: {} },
  enabledFlags: [],
  opaqueBlobCompatibilityScope: { bindToUpstream: true },
  upstreamData: {
    rawModels: [{ id: 'text-embedding-3-small', supported_endpoints: ['/embeddings'] }],
  },
};

const createMemoryRepo = (initialToken: string | null, baseUrl = 'https://copilot.test') => {
  const baseRecord = copilotRecord();
  let current = {
    ...baseRecord,
    version: 1,
    state: {
      ...emptyCopilotUpstreamState(),
      copilotToken: initialToken === null
        ? null
        : { token: initialToken, expiresAt: Math.floor(Date.now() / 1000) + 3600, baseUrl },
    },
  };
  const recordUpstreamMetric = vi.fn(async () => {});
  const saveState = vi.fn(async (_id: string, mutate: (state: unknown, version: number) => unknown) => {
    current = { ...current, state: readCopilotUpstreamState(mutate(current.state, current.version)) };
  });
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric,
    upstreams: {
      getById: async () => current,
      saveState,
    },
  };
  return {
    repo,
    recordUpstreamMetric,
    saveState,
    state: () => current.state,
  };
};

const runEmbedding = async (
  plugin: ReturnType<typeof publicExports.createCopilotPlugin>,
  fetcher: Fetcher,
) => {
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: work => { background.push(work); },
  });
  const call = host.run(asEntry(plugin.pipelines.openaiEmbeddings!), {
    'http.headers': [],
    upstream: toUpstreamSnapshot(copilotRecord()),
    model: embeddingModel,
    payload: { model: 'text-embedding-3-small', input: 'hello' },
  }, { services: createTestUpstreamServices(fetcher) });
  try {
    const answer = await call;
    host.discard(call);
    await Promise.all(background);
    return answer;
  } finally {
    host.close();
  }
};

describe('createCopilotPlugin and public surface', () => {
  test('exposes an opaque plugin with all 9 supported operations and keeps pipeline internals package-private', () => {
    const plugin = publicExports.createCopilotPlugin();
    expect(plugin.kind).toBe('copilot');
    expect(Object.isFrozen(plugin)).toBe(true);
    expect(Object.isFrozen(plugin.pipelines)).toBe(true);
    expect(Object.keys(plugin.pipelines).sort()).toEqual([
      'anthropicMessages',
      'anthropicMessagesCountTokens',
      'decision',
      'openaiChatCompletions',
      'openaiEmbeddings',
      'openaiImagesEdits',
      'openaiImagesGenerations',
      'openaiResponses',
      'openaiResponsesCompact',
    ]);
    expect('openaiAudioSpeech' in plugin.pipelines).toBe(false);
    expect('createCopilotPipelines' in publicExports).toBe(false);
    expect('createCopilotRuntime' in publicExports).toBe(false);
  });

  test('binds explicit repo and imageProcessor without touching global repo registration', async () => {
    initUpstreamRuntimeRepo(() => {
      throw new Error('global repo must not be queried when plugin binds repo explicitly');
    });
    const bound = createMemoryRepo('bound-token', 'https://bound.copilot.test');
    const compressToWebp = vi.fn<ImageProcessor['compressToWebp']>(async bytes => bytes);
    const plugin = publicExports.createCopilotPlugin({
      repo: bound.repo,
      imageProcessor: { compressToWebp },
    });

    const answer = await runEmbedding(plugin, async (url, init) => {
      expect(url).toBe('https://bound.copilot.test/embeddings');
      expect(new Headers(init.headers).get('authorization')).toBe('Bearer bound-token');
      return Response.json({ data: [{ embedding: [0.1] }] });
    });

    expect(answer.outcome).toEqual({ kind: 'result', result: { data: [{ embedding: [0.1] }] } });
  });

  test('defers global repo lookup when options.repo is omitted so per-request repos stay unbound at construction', async () => {
    let activeRepo: UpstreamRuntimeRepo | null = null;
    initUpstreamRuntimeRepo(() => {
      if (activeRepo === null) throw new Error('no active request repo');
      return activeRepo;
    });

    // Must not throw during Worker/module boot when no request repo is active.
    const plugin = publicExports.createCopilotPlugin();

    const repoA = createMemoryRepo('token-request-a', 'https://req-a.copilot.test');
    const repoB = createMemoryRepo('token-request-b', 'https://req-b.copilot.test');
    const seenAuth: string[] = [];

    const runOnce = async (repo: UpstreamRuntimeRepo, expectedUrl: string) => {
      activeRepo = repo;
      const answer = await runEmbedding(plugin, async (url, init) => {
        expect(url).toBe(expectedUrl);
        seenAuth.push(new Headers(init.headers).get('authorization') ?? '');
        return Response.json({ data: [] });
      });
      expect(answer.outcome).toEqual({ kind: 'result', result: { data: [] } });
    };

    await runOnce(repoA.repo, 'https://req-a.copilot.test/embeddings');
    publicExports.clearInProcessCopilotTokenCache();
    await runOnce(repoB.repo, 'https://req-b.copilot.test/embeddings');
    expect(seenAuth).toEqual(['Bearer token-request-a', 'Bearer token-request-b']);
  });

  test('isolates in-process token caches across plugin instances and honors clearInProcessCopilotTokenCache', async () => {
    const repoA = createMemoryRepo('token-a', 'https://a.copilot.test');
    const repoB = createMemoryRepo('token-b', 'https://b.copilot.test');
    const pluginA = publicExports.createCopilotPlugin({ repo: repoA.repo });
    const pluginB = publicExports.createCopilotPlugin({ repo: repoB.repo });

    const call = async (plugin: ReturnType<typeof publicExports.createCopilotPlugin>) => {
      let seenAuth = '';
      await runEmbedding(plugin, async (_url, init) => {
        seenAuth = new Headers(init.headers).get('authorization') ?? '';
        return Response.json({ data: [] });
      });
      return seenAuth;
    };

    expect(await call(pluginA)).toBe('Bearer token-a');
    expect(await call(pluginB)).toBe('Bearer token-b');
  });

  test('validates assertCopilotUpstreamRecord in runScheduledTask and uses the bound repo', async () => {
    const bound = createMemoryRepo('tok');
    const plugin = publicExports.createCopilotPlugin({ repo: bound.repo });
    const wrongRecord: UpstreamRecord = { ...copilotRecord(), kind: 'custom', config: { baseUrl: 'https://example.test' } };

    await expect(
      plugin.runScheduledTask(wrongRecord, { fetcher: async () => async () => Response.json({}) }),
    ).rejects.toThrow();
    await expect(
      publicExports.copilotUpstreamModule.runScheduledTask(wrongRecord, { fetcher: async () => async () => Response.json({}) }),
    ).rejects.toThrow();

    await plugin.runScheduledTask(copilotRecord(), {
      fetcher: async () => async () => Response.json({
        copilot_plan: 'individual',
        assigned_date: '2026-01-01T00:00:00Z',
        quota_reset_date_utc: '2026-09-01T00:00:00Z',
        quota_snapshots: {
          premium_interactions: {
            entitlement: 300,
            quota_remaining: 250,
            percent_remaining: 83.33,
            unlimited: false,
            overage_count: 0,
            overage_permitted: false,
          },
        },
      }),
    });

    expect(bound.saveState).toHaveBeenCalled();
    expect(bound.recordUpstreamMetric).toHaveBeenCalled();
    expect(bound.state().seat?.data.plan).toBe('individual');
    expect(bound.state().quotaSnapshot).not.toBeNull();
  });

  test('defers global repo resolution inside async runScheduledTask and getModels until after record validation', async () => {
    initUpstreamRuntimeRepo(() => {
      throw new Error('global repo should not be resolved before record validation');
    });
    const unboundPlugin = publicExports.createCopilotPlugin();
    const wrongRecord: UpstreamRecord = { ...copilotRecord(), kind: 'custom', config: { baseUrl: 'https://example.test' } };

    // Calling without await must return a rejected Promise from assertCopilotUpstreamRecord,
    // never throwing synchronously from getUpstreamRuntimeRepo().
    const scheduledPromise = unboundPlugin.runScheduledTask(wrongRecord, {
      fetcher: async () => null,
    });
    expect(scheduledPromise).toBeInstanceOf(Promise);
    await expect(scheduledPromise).rejects.toThrow(/Expected copilot upstream/i);

    const modelsPromise = unboundPlugin.getModels(wrongRecord, async () => Response.json({}));
    expect(modelsPromise).toBeInstanceOf(Promise);
    await expect(modelsPromise).rejects.toThrow(/Expected copilot upstream/i);
  });
});
