import { expect, test } from 'vitest';

import { profile, rawModel, record, usage } from './fixtures.ts';
import { createKimiCodePlugin, readKimiCodeUpstreamState } from '../src/index.ts';
import { asEntry, createHostScope } from '@floway-dev/pipeline';
import { sseResponse } from '@floway-dev/test-utils';
import { initUpstreamRuntimeRepo, toUpstreamModelSnapshot, toUpstreamSnapshot, type Fetcher, type UpstreamModel, type UpstreamRuntimeRepo } from '@floway-dev/upstream';

const createIsolatedRepo = (initial: unknown = null) => {
  let state = initial;
  const metrics: Array<{ name: string; value: number }> = [];
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async (_id, name, _labels, value) => { metrics.push({ name, value }); },
    upstreams: {
      getById: async () => ({ ...record({ state }), version: 1 }),
      saveState: async (_id, update) => { state = update(state, 1); },
    },
  };
  return { repo, read: () => readKimiCodeUpstreamState(state), metrics };
};

test('createKimiCodePlugin binds its private repo for data-plane probes and scheduled tasks without touching global repo', async () => {
  initUpstreamRuntimeRepo(() => {
    throw new Error('Global upstream runtime repo must not be accessed when plugin repo is bound');
  });

  const isolated = createIsolatedRepo(null);
  const plugin = createKimiCodePlugin({ repo: isolated.repo });
  expect(plugin.kind).toBe('kimi-code');
  expect(plugin.defaultFlags['vendor-kimi']).toBe(true);
  expect(Object.keys(plugin.pipelines).sort()).toEqual([
    'anthropicMessages',
    'anthropicMessagesCountTokens',
    'openaiChatCompletions',
    'openaiResponses',
  ]);

  const models = await plugin.getModels(record(), async url => {
    expect(url).toBe('https://api.kimi.com/coding/v1/models');
    return Response.json({ data: [rawModel({ id: 'k3.1-pro', display_name: 'K3.1 Pro' })] });
  });
  expect(models).toHaveLength(1);

  const probePaths: string[] = [];
  const fetcher: Fetcher = async url => {
    const { pathname } = new URL(url);
    if (pathname === '/coding/v1/chat/completions') {
      return sseResponse('data: {"choices":[]}\n\n');
    }
    probePaths.push(pathname);
    return Response.json(pathname.endsWith('/usages') ? usage() : profile);
  };

  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: work => { background.push(work); },
  });
  const model: UpstreamModel = models[0]!;
  const call = host.run(asEntry(plugin.pipelines.openaiChatCompletions!), {
    'http.headers': [],
    upstream: toUpstreamSnapshot(record({ state: null })),
    model: toUpstreamModelSnapshot(model),
    payload: { model: model.id, messages: [] },
  }, {
    services: { fetcher: async () => fetcher },
  });
  const answer = await call;
  if (answer.outcome.kind !== 'stream') throw new Error('Expected stream');
  for await (const item of host.read(answer.outcome.stream)) {
    expect(item.ok).toBe(true);
  }
  host.discard(call);
  host.close();
  await Promise.all(background);

  expect(probePaths.sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
  expect(isolated.read().usageProbe?.observation?.data).toEqual(usage());
  expect(isolated.read().accountProbe?.observation?.data.userId).toBe(profile.user_id);
  expect(isolated.metrics).toEqual([
    { name: 'quota.used_percent', value: 25 },
    { name: 'quota.used_percent', value: 50 },
  ]);

  const scheduledRepo = createIsolatedRepo(null);
  const scheduledPlugin = createKimiCodePlugin({ repo: scheduledRepo.repo });
  const scheduledCalls: string[] = [];
  const scheduledFetcher: Fetcher = async url => {
    scheduledCalls.push(new URL(url).pathname);
    return Response.json(url.endsWith('/usages') ? usage() : profile);
  };
  await scheduledPlugin.runScheduledTask(
    record({ state: null, usageRefreshIntervalMinutes: 5 }),
    { fetcher: async () => scheduledFetcher },
  );
  expect(scheduledCalls.sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
  expect(scheduledRepo.read().usageProbe?.observation?.data).toEqual(usage());
});

test('createKimiCodePlugin falls back to global runtime repo when no repo option is supplied', async () => {
  const globalRepo = createIsolatedRepo(null);
  initUpstreamRuntimeRepo(() => globalRepo.repo);

  const plugin = createKimiCodePlugin();
  const fetcher: Fetcher = async url => {
    expect(url).toContain('https://api.kimi.com/coding/v1/');
    return Response.json(url.endsWith('/usages') ? usage() : profile);
  };
  await plugin.runScheduledTask(
    record({ state: null, usageRefreshIntervalMinutes: 5 }),
    { fetcher: async () => fetcher },
  );
  expect(globalRepo.read().usageProbe?.observation?.data).toEqual(usage());
});
