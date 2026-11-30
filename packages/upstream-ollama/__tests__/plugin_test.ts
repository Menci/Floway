import { expect, test, vi } from 'vitest';

import { CREDIT_BALANCE, USAGE_TOTALS } from './usage-fixture.ts';
import { createOllamaPlugin } from '../src/index.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { createTestUpstreamServices, stubUpstreamModelSnapshot, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import { initUpstreamRuntimeRepo, type Fetcher, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

const buildRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'ollama-plugin-test',
  kind: 'ollama',
  name: 'Ollama Cloud',
  enabled: true,
  usageRefreshIntervalMinutes: 1,
  sortOrder: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  config: { baseUrl: 'https://ollama.test/proxy', apiKey: 'ollama-secret', cloudUsage: true },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const createMemoryRepo = (record: UpstreamRecord) => {
  let state = record.state;
  const getById = vi.fn(async () => ({ ...record, state, version: 1 }));
  const saveState = vi.fn(async (_id: string, mutate: (current: unknown, version: number) => unknown) => {
    state = mutate(state, 1);
  });
  const recordUpstreamMetric = vi.fn(async () => {});
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric,
    upstreams: { getById, saveState },
  };
  return { repo, getById, saveState, recordUpstreamMetric, readState: () => readOllamaUpstreamState(state) };
};

const cloudFetcher: Fetcher = async url => {
  const path = new URL(url).pathname.replace(/^\/proxy/u, '');
  if (path === '/api/usage') return Response.json(USAGE_TOTALS);
  if (path === '/api/balance') return Response.json(CREDIT_BALANCE);
  if (path === '/api/me') return Response.json({ Name: 'Operator', Plan: 'pro' });
  return Response.json({ object: 'list', data: [] });
};

test('createOllamaPlugin defers global repo lookup until execution and tracks per-request repo swaps without pinning', async () => {
  // Construct BEFORE initUpstreamRuntimeRepo() has been called in this process.
  const plugin = createOllamaPlugin();
  const pipeline = plugin.pipelines.openaiEmbeddings;
  if (pipeline === undefined) throw new Error('Expected openaiEmbeddings pipeline');

  const record = buildRecord();
  const requestOneRepo = createMemoryRepo(record);
  const requestTwoRepo = createMemoryRepo(record);

  const runOnce = async (repo: UpstreamRuntimeRepo) => {
    initUpstreamRuntimeRepo(() => repo);
    const background: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { background.push(work); } });
    const call = host.run(asEntry(pipeline), {
      'http.headers': [],
      upstream: stubUpstreamSnapshot({ id: record.id, kind: 'ollama', config: record.config }),
      model: stubUpstreamModelSnapshot({ id: 'embed', upstreamModelId: 'nomic-embed', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }),
      payload: { model: 'embed', input: 'hello' },
    }, { services: createTestUpstreamServices(cloudFetcher) });
    expect((await call).outcome).toEqual({ kind: 'result', result: { object: 'list', data: [] } });
    host.discard(call);
    host.close();
    await Promise.all(background);
  };

  await runOnce(requestOneRepo.repo);
  expect(requestOneRepo.saveState).toHaveBeenCalledTimes(2);
  expect(requestTwoRepo.saveState).not.toHaveBeenCalled();

  await runOnce(requestTwoRepo.repo);
  expect(requestOneRepo.saveState).toHaveBeenCalledTimes(2);
  expect(requestTwoRepo.saveState).toHaveBeenCalledTimes(2);

  await plugin.runScheduledTask(record, { fetcher: async () => cloudFetcher });
  expect(requestTwoRepo.saveState).toHaveBeenCalledTimes(3);
  expect(requestOneRepo.saveState).toHaveBeenCalledTimes(2);
});

test('createOllamaPlugin exposes kind, defaultFlags, control-plane hooks, and all 9 pipelines', () => {
  const { repo } = createMemoryRepo(buildRecord());
  const plugin = createOllamaPlugin({ repo });
  expect(plugin.kind).toBe('ollama');
  expect(plugin.defaultFlags['openai-responses-store-false']).toBe(true);
  expect(Object.keys(plugin.pipelines).toSorted()).toEqual([
    'anthropicMessages',
    'anthropicMessagesCountTokens',
    'decision',
    'openaiAudioTranscriptions',
    'openaiChatCompletions',
    'openaiCompletions',
    'openaiEmbeddings',
    'openaiResponses',
    'openaiResponsesCompact',
  ]);
});

test('createOllamaPlugin stays strictly bound to an explicitly injected repo for data-plane probes and scheduled tasks', async () => {
  const record = buildRecord();
  const globalRepo = createMemoryRepo(record);
  const pluginRepo = createMemoryRepo(record);
  initUpstreamRuntimeRepo(() => globalRepo.repo);

  const plugin = createOllamaPlugin({ repo: pluginRepo.repo });
  const pipeline = plugin.pipelines.openaiEmbeddings;
  if (pipeline === undefined) throw new Error('Expected openaiEmbeddings pipeline');

  const background: Promise<unknown>[] = [];
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: work => { background.push(work); } });
  const call = host.run(asEntry(pipeline), {
    'http.headers': [],
    upstream: stubUpstreamSnapshot({ id: record.id, kind: 'ollama', config: record.config }),
    model: stubUpstreamModelSnapshot({ id: 'embed', upstreamModelId: 'nomic-embed', kind: 'embedding', endpoints: { openaiEmbeddings: {} } }),
    payload: { model: 'embed', input: 'hello' },
  }, { services: createTestUpstreamServices(cloudFetcher) });

  const answer = await call;
  expect(answer.outcome).toEqual({ kind: 'result', result: { object: 'list', data: [] } });
  host.discard(call);
  host.close();
  await Promise.all(background);

  expect(pluginRepo.saveState).toHaveBeenCalledTimes(2);
  expect(pluginRepo.recordUpstreamMetric).toHaveBeenCalled();
  expect(pluginRepo.readState().account?.name).toBe('Operator');
  expect(pluginRepo.readState().usageProbe?.observation).not.toBeNull();

  await plugin.runScheduledTask(record, { fetcher: async () => cloudFetcher });
  expect(pluginRepo.saveState).toHaveBeenCalledTimes(3);
  expect(globalRepo.getById).not.toHaveBeenCalled();
  expect(globalRepo.saveState).not.toHaveBeenCalled();
  expect(globalRepo.recordUpstreamMetric).not.toHaveBeenCalled();
});
