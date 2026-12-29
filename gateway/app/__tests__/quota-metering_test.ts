import { expect, it } from 'vitest';

import { buildCustomUpstreamRecord, requestApp, requestAppWithWarmModels, setupAppTest } from './test-utils/app.ts';
import { readQuotaPeriod } from '@floway-dev/gateway-catalog';
import { type QuotaRecord, usageHourAt } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const contents = [{ role: 'user', parts: [{ text: 'Hello' }] }];

it.each([
  { path: '/v1beta/models/chat:generateContent', body: { contents } },
  { path: '/v1beta/models/chat:countTokens', body: { contents } },
  {
    path: '/v1beta/decisions',
    body: { model: 'decision', input: 'Hello', questions: { greeting: { type: 'noul', instructions: 'Is this a greeting?' } } },
  },
])('returns a Gemini RPC error on $path when the user quota is exhausted', async ({ path, body }) => {
  const { repo, apiKey } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
    config: {
      baseUrl: 'https://quota.example.com', apiKey: 'fake', ingressHeadersRules: [],
      endpoints: { geminiGenerateContent: {} }, modelsFetch: { enabled: false, authStyle: 'bearer' },
    },
  }), {
    manualModels: [
      { upstreamModelId: 'chat', kind: 'generation', endpoints: { geminiGenerateContent: {} } },
      { upstreamModelId: 'decision', kind: 'decision', endpoints: { decision: {} }, decisionTarget: { protocol: 'typesafe-systemone' } },
    ],
  });
  expect(await repo.userQuotas.insert({
    id: crypto.randomUUID(), userId: apiKey.userId, upstreamId: null, limitUsd: '1', enforce: true,
    reset: { kind: 'manual' }, startsAt: Date.now(), spentUsd: '1', unpriced: false,
  })).toBe(true);
  const calls: string[] = [];
  await withMockedFetch(request => {
    calls.push(request.url);
    return jsonResponse({});
  }, async () => {
    const response = await requestAppWithWarmModels(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': apiKey.key },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(429);
    expect(await response.json()).toEqual({
      error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Floway user quota reached.' },
    });
  });
  expect(calls).toEqual([]);
});

it('skips exhausted upstreams and blocks all keys at the user hard limit until reset', async () => {
  const { repo, apiKey, adminSession } = await setupAppTest();
  await repo.upstreams.deleteAll();
  const model = 'quota-embedding';
  for (const [id, sortOrder] of [['primary', 0], ['fallback', 1]] as const) {
    await saveUpstreamForTest(repo.upstreams, buildCustomUpstreamRecord({
      id, name: id, sortOrder,
      config: {
        baseUrl: `https://${id}.example.com`, ingressHeadersRules: [], apiKey: 'fake', endpoints: { openaiEmbeddings: {} },
        modelsFetch: { enabled: true, authStyle: 'bearer' },
      },
    }));
  }
  const secondKey = { ...apiKey, id: 'second-key', key: 'second-raw-key', serverSecret: 'ab'.repeat(32) };
  await repo.apiKeys.save(secondKey);
  const quota = (scope: string | null, limitUsd: string, enforce: boolean): QuotaRecord => ({
    id: crypto.randomUUID(), userId: apiKey.userId, upstreamId: scope, limitUsd, enforce, reset: { kind: 'manual' },
    startsAt: Date.now(), spentUsd: '0', unpriced: false,
  });
  const primary: QuotaRecord = { ...quota('primary', '0.4', true), reset: { kind: 'day' } };
  const total = quota(null, '0.7', false);
  await repo.usage.set({
    keyId: secondKey.id, upstream: 'primary', model, hour: usageHourAt(Date.now()),
    requests: 1, pricingSelector: {}, metrics: [{ metric: 'input_tokens', quantity: '2', unitPrice: '0.1' }],
  });
  await repo.userQuotas.insert(primary);
  await repo.userQuotas.insert(total);
  const calls: string[] = [];
  const request = (key: string, warm = false) => (warm ? requestAppWithWarmModels : requestApp)('/v1/embeddings', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': key },
    body: JSON.stringify({ model, input: 'hello' }),
  });
  await withMockedFetch(upstream => {
    const url = new URL(upstream.url);
    if (url.pathname === '/v1/models') return jsonResponse({
      data: [{
        id: model, kind: 'embedding', pricing: { entries: [{ rates: { input_tokens: '0.1' } }] },
      }],
    });
    if (url.pathname === '/v1/embeddings') {
      calls.push(url.hostname);
      return jsonResponse({ object: 'list', model, data: [], usage: { prompt_tokens: 5, total_tokens: 5 } });
    }
    throw new Error(`Unexpected upstream request: ${upstream.url}`);
  }, async () => {
    expect((await request(apiKey.key, true)).status).toBe(200);
    const current = await readQuotaPeriod(repo, (await repo.userQuotas.get(primary.id))!, Date.now());
    expect(current).toMatchObject({ spentUsd: '0.7' });
    expect((await request(secondKey.key)).status).toBe(200);
    expect((await request(apiKey.key)).status).toBe(200);
    expect(calls).toEqual(['primary.example.com', 'fallback.example.com', 'fallback.example.com']);
    expect(await repo.userQuotas.get(total.id)).toMatchObject({ spentUsd: '1.5' });

    const headers = { 'x-floway-session': adminSession, 'content-type': 'application/json' };
    const path = `/api/user-quotas/${total.id}`;
    const updated = await requestApp(path, {
      method: 'PUT', headers,
      body: JSON.stringify({ limitUsd: total.limitUsd, hardLimitUsd: '2', enforce: true, reset: total.reset }),
    });
    expect(updated.status).toBe(200);
    expect((await request(secondKey.key)).status).toBe(200);
    expect(calls.at(-1)).toBe('fallback.example.com');
    for (const key of [apiKey.key, secondKey.key]) {
      const denied = await request(key);
      expect(denied.status).toBe(429);
      expect(await denied.json()).toMatchObject({ error: { code: 'user_quota_exceeded' } });
    }
    expect(calls).toHaveLength(4);
    expect(await repo.userQuotas.get(total.id)).toMatchObject({ spentUsd: '2' });
    expect((await requestApp(`${path}/reset`, { method: 'POST', headers })).status).toBe(200);
    expect((await request(apiKey.key)).status).toBe(200);
    expect(calls).toHaveLength(5);
  });
});
