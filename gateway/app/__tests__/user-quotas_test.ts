import { expect, it } from 'vitest';

import { buildChatGPTUpstreamRecord, requestApp, setupAppTest } from './test-utils/app.ts';
import { chargeUserQuota } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { createUpstreamRuntimeRepo } from '@floway-dev/upstream';
import { putChatGPTQuota } from '@floway-dev/upstream-chatgpt';

it('lets admins manage quotas while users can only read their own usage', async () => {
  const { repo, adminSession, apiKey } = await setupAppTest();
  const session = await repo.sessions.create(apiKey.userId, null);
  const request = (path: string, sendAs: string, method = 'GET', json?: unknown) => requestApp(`/api/${path}`, {
    method,
    headers: { 'x-floway-session': sendAs, 'content-type': 'application/json' },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  });
  const policy = { limitUsd: '0.50', enforce: true, reset: { kind: 'manual' } };
  const input = { ...policy, userId: apiKey.userId, upstreamId: null };
  expect((await request('user-quotas', session.id, 'POST', input)).status).toBe(403);
  expect((await request('user-quotas', adminSession, 'POST', { ...input, limitUsd: '0' })).status).toBe(400);
  const response = await request('user-quotas', adminSession, 'POST', input);
  expect(response.status).toBe(201);
  const { id } = await response.json();
  expect((await request('user-quotas', adminSession, 'POST', input)).status).toBe(409);
  expect((await request('user-quotas', adminSession, 'POST', { ...input, userId: 1 })).status).toBe(201);
  await chargeUserQuota(repo, apiKey.userId, 'u1', { spentUsd: '0.9', unpriced: false });
  const userData = await (await request('user-quotas?userId=1', session.id)).json();
  expect(userData.options).toBeNull();
  expect(userData.quotas).toHaveLength(1);
  expect(userData.quotas[0]).toMatchObject({ id, userId: apiKey.userId, ratio: '1.8', severity: 'error' });
  expect(userData.quotas[0]).not.toHaveProperty('revision');
  expect((await (await request('user-quotas', adminSession)).json()).quotas).toHaveLength(2);
  for (const [path, method] of [[`user-quotas/${id}`, 'PUT'], [`user-quotas/${id}/reset`, 'POST'], [`user-quotas/${id}`, 'DELETE']]) {
    expect((await request(path, session.id, method, method === 'PUT' ? policy : undefined)).status).toBe(403);
  }
  expect((await request(`user-quotas/${id}`, adminSession, 'PUT', { ...policy, enforce: false, limitUsd: '2' })).status).toBe(200);
  expect(await repo.userQuotas.get(id)).toMatchObject({ spentUsd: '0.9', limitUsd: '2', enforce: false });
  expect((await request(`user-quotas/${id}/reset`, adminSession, 'POST')).status).toBe(200);
  expect(await repo.userQuotas.get(id)).toMatchObject({ spentUsd: '0', limitUsd: '2', enforce: false });
  expect((await request(`user-quotas/${id}`, adminSession, 'DELETE')).status).toBe(200);
  expect((await (await request('user-quotas', session.id)).json()).quotas).toEqual([]);
});

it('keeps the displayed quota separate from the exact hard limit and preserves usage on edits', async () => {
  const { repo, adminSession, apiKey } = await setupAppTest();
  const headers = { 'x-floway-session': adminSession, 'content-type': 'application/json' };
  const post = (input: unknown) => requestApp('/api/user-quotas', { method: 'POST', headers, body: JSON.stringify(input) });
  const policy = { limitUsd: '10', enforce: true, reset: { kind: 'manual' } };
  const input = { ...policy, userId: apiKey.userId, upstreamId: null };
  for (const hardLimitUsd of ['0', '9.999999999999', 'bad', '10.0000000000001']) {
    expect((await post({ ...input, hardLimitUsd })).status).toBe(400);
  }
  expect((await post({ ...input, limitUsd: 'bad', hardLimitUsd: '15' })).status).toBe(400);
  const created = await post({ ...input, hardLimitUsd: '15.00' });
  expect(created.status).toBe(201);
  const { id } = await created.json();
  const update = (change: object) => requestApp(`/api/user-quotas/${id}`, {
    method: 'PUT', headers, body: JSON.stringify({ ...policy, ...change }),
  });
  const read = async () => {
    const response = await requestApp('/api/user-quotas', { headers });
    expect(response.status).toBe(200);
    return (await response.json()).quotas[0];
  };
  const charge = (spentUsd: string) => chargeUserQuota(repo, apiKey.userId, 'up_mock', { spentUsd, unpriced: false });
  await charge('14.999999999999999999');
  expect(await read()).toMatchObject({ limitUsd: '10', hardLimitUsd: '15', severity: 'error', blocked: false });
  await charge('0.000000000000000001');
  expect(await read()).toMatchObject({ spentUsd: '15', ratio: '1.5', blocked: true });
  expect((await update({ hardLimitUsd: '9' })).status).toBe(400);
  expect((await update({ hardLimitUsd: '16' })).status).toBe(200);
  expect(await read()).toMatchObject({ spentUsd: '15', hardLimitUsd: '16', blocked: false });
  expect((await update({ hardLimitUsd: null })).status).toBe(200);
  expect(await read()).toMatchObject({ spentUsd: '15', hardLimitUsd: null, blocked: true });
  expect((await update({ enforce: false })).status).toBe(200);
  expect(await read()).toMatchObject({ spentUsd: '15', blocked: false });
});

it('binds quotas to the observed cycle using provider reset rules', async () => {
  const { repo, adminSession, apiKey } = await setupAppTest();
  const upstream = buildChatGPTUpstreamRecord();
  await saveUpstreamForTest(repo.upstreams, upstream);
  const metric = { name: 'quota.window.used_percent', labels: { limit: 'codex', window_seconds: 18_000 } };
  const start = Date.now() - 60_000;
  await repo.upstreamMetrics.record({ upstreamId: upstream.id, ...metric, timestamp: start - 60_000, value: 8 });
  await repo.upstreamMetrics.record({ upstreamId: upstream.id, ...metric, timestamp: start, value: 0 });
  await repo.upstreamMetrics.record({ upstreamId: upstream.id, name: 'credits.balance', labels: {}, timestamp: Date.now(), value: 5 });
  const route = `/api/user-quota-reset-options/${upstream.id}`;
  expect((await requestApp(route, { headers: { 'x-api-key': apiKey.key } })).status).toBe(403);
  const headers = { 'x-floway-session': adminSession, 'content-type': 'application/json' };
  const result = await requestApp(route, { headers });
  expect(result.status).toBe(200);
  const { metrics } = await result.json();
  expect(metrics).toHaveLength(1);
  expect(metrics[0].metric).toEqual(metric);
  expect(metrics[0].display).toMatchObject({ kind: upstream.kind, windowSeconds: 18_000 });
  const create = (name: string) => requestApp('/api/user-quotas', {
    method: 'POST', headers, body: JSON.stringify({
      userId: apiKey.userId, upstreamId: null, limitUsd: '1', enforce: true,
      reset: { kind: 'upstream', upstreamId: upstream.id, metric: { ...metric, name }, full: 100 },
    }),
  });
  expect((await create('credits.balance')).status).toBe(400);
  const valid = await create(metric.name);
  expect(valid.status).toBe(201);
  const { id } = await valid.json();
  const cycle = await requestApp('/api/upstream-metrics/resets', {
    method: 'POST', headers, body: JSON.stringify({ upstream_id: upstream.id, metric, full: 0, view: 'cycle', before: Date.now() }),
  });
  expect(await cycle.json()).toEqual({ starts: [start], hasMore: false });
  const { quotas } = await (await requestApp('/api/user-quotas', { headers })).json();
  expect(quotas[0]).toMatchObject({ id, startsAt: start, waitingForReset: false, resetDisplay: { kind: upstream.kind } });
  expect((await requestApp(`/api/user-quotas/${id}/reset`, { method: 'POST', headers })).status).toBe(409);
});

it('publishes the selected upstream deadline to members without moving the usage period', async () => {
  const { repo, apiKey } = await setupAppTest();
  const session = await repo.sessions.create(apiKey.userId, null);
  const upstream = buildChatGPTUpstreamRecord();
  await saveUpstreamForTest(repo.upstreams, upstream);
  const now = Date.now();
  const observedStart = now - 90 * 60_000;
  const metric = { name: 'quota.window.used_percent', labels: { limit: 'codex', window_seconds: 18_000 } };
  await repo.upstreamMetrics.record({ upstreamId: upstream.id, ...metric, timestamp: observedStart - 60_000, value: 50 });
  await repo.upstreamMetrics.record({ upstreamId: upstream.id, ...metric, timestamp: observedStart, value: 0 });
  const id = crypto.randomUUID();
  await repo.userQuotas.insert({
    id, userId: apiKey.userId, upstreamId: null, limitUsd: '1', enforce: true, startsAt: now, spentUsd: '0', unpriced: false,
    reset: { kind: 'upstream', upstreamId: upstream.id, metric },
  });
  const quota = async () => {
    const result = await requestApp('/api/user-quotas', { headers: { 'x-floway-session': session.id } });
    expect(result.status).toBe(200);
    return (await result.json()).quotas[0];
  };
  expect(await quota()).toMatchObject({ id, startsAt: observedStart, renewsAt: null });

  const deadline = now + 2 * 3_600_000;
  const snapshot = {
    observed_at: new Date(now - 30_000).toISOString(), active_limit: 'codex',
    primary_window_minutes: 300, primary_used_percent: 25, primary_reset_after_at: new Date(deadline).toISOString(),
    secondary_window_minutes: 10_080, secondary_used_percent: 45, secondary_reset_after_at: new Date(now + 3 * 86_400_000).toISOString(),
  };
  const runtimeRepo = createUpstreamRuntimeRepo(repo);
  await putChatGPTQuota(runtimeRepo, upstream.id, 'acc', snapshot);
  expect(await quota()).toMatchObject({ id, startsAt: observedStart, renewsAt: deadline });
  await putChatGPTQuota(runtimeRepo, upstream.id, 'acc', {
    ...snapshot, observed_at: new Date(now).toISOString(), primary_reset_after_at: new Date(now - 60_000).toISOString(),
  });
  expect(await quota()).toMatchObject({ id, startsAt: observedStart, renewsAt: null });
});
