import { expect, test, vi } from 'vitest';

import { kimiCodeControlPlaneRegistration } from '../src/index.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { MOCKED_FETCH_EGRESS, setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';
import type { BlueprintUpstreamRecordBase } from '@floway-dev/upstream-control-plane';
import { createVendorControlPlaneRouteTestApp } from '@floway-dev/upstream-control-plane/testing';

const config = { region: 'china', apiKey: 'sk-kimi-obviously-fake-test-key' } as const;

const quota = {
  limits: [{ window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' }, detail: { limit: '100', remaining: '75', resetTime: '2026-12-01T00:00:00Z' } }],
  usages: {
    limit_5h: { used_ratio: 0.25, reset_time: '2026-12-01T00:00:00Z' },
    limit_month_total: { used_ratio: 0.5, reset_time: '2026-12-01T00:00:00Z' },
    limit_month_code: { used_ratio: 0.2, reset_time: '2026-12-01T00:00:00Z' },
  },
};

const profile = { user_id: 'fake-user', nickname: 'Test account', user_level_name: 'Ultra', goods_version: 2 };

const authed = (session: string, body: unknown): RequestInit => ({
  method: 'POST',
  headers: { 'x-floway-session': session, 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

const kimiRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_kimi_code',
  kind: 'kimi-code',
  config,
  state: null,
  name: 'Kimi Code',
  enabled: true,
  usageRefreshIntervalMinutes: 5,
  sortOrder: 0,
  createdAt: '',
  updatedAt: '',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: MOCKED_FETCH_EGRESS,
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

const serializeBase = (record: UpstreamRecord): BlueprintUpstreamRecordBase & { hue: number } => ({
  id: record.id,
  name: record.name,
  enabled: record.enabled,
  usage_refresh_interval_minutes: record.usageRefreshIntervalMinutes,
  sort_order: record.sortOrder,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  option_overrides: record.optionOverrides,
  option_defaults: kimiCodeControlPlaneRegistration.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const draft = () => {
  const { hue: _hue, ...base }: BlueprintUpstreamRecordBase & { hue: number } = serializeBase(kimiRecord({ id: '', name: '' }));
  return {
    ...kimiCodeControlPlaneRegistration.serializeBlueprint(base),
    config,
    proxy_fallback_list: MOCKED_FETCH_EGRESS,
  };
};

const fullEnvelope = (record: UpstreamRecord) =>
  kimiCodeControlPlaneRegistration.serializeFull(serializeBase(record), record, []);

const fullUpstreamActionError = async (subject: { isAdmin: boolean }, upstreamId: string) => {
  if (upstreamId === '') {
    return subject.isAdmin ? null : { status: 403 as const, error: 'Creating upstream credentials requires administrator privileges' };
  }
  const existing = await getRepo().upstreams.getById(upstreamId);
  if (existing === null) return { status: 404 as const, error: 'Upstream not found' };
  return subject.isAdmin ? null : { status: 403 as const, error: 'Full upstream access required' };
};

const createApp = () =>
  createVendorControlPlaneRouteTestApp(kimiCodeControlPlaneRegistration, { fullUpstreamActionError });

test('draft quota and optional profile probes use coding auth and do not persist a record', async () => {
  const { adminSession, repo } = await setupAppTest({ upstream: null });
  const app = createApp();
  const before = await repo.upstreams.list();
  const paths: string[] = [];

  await withMockedFetch(request => {
    paths.push(new URL(request.url).pathname);
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    return request.url.endsWith('/usages')
      ? Response.json(quota)
      : new Response(`profile not available for ${config.apiKey}`, { status: 404 });
  }, async () => {
    const response = await app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: draft() }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.observation.data).toEqual(quota);
    expect(body.account).toBeNull();
    expect(body.accountError).toContain('404');
    expect(JSON.stringify(body)).not.toContain(config.apiKey);
  });

  expect(paths.sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
  expect(await repo.upstreams.list()).toEqual(before);
});

test('saved quota and profile actions persist observations, metrics and a redacted dashboard record', async () => {
  const { adminSession, repo } = await setupAppTest({ upstream: null });
  const app = createApp();
  const record = kimiRecord();
  await saveUpstreamForTest(repo.upstreams, record);

  await withMockedFetch(request => Response.json(request.url.endsWith('/usages') ? quota : profile), async () => {
    const response = await app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: fullEnvelope(record) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      observation: { data: quota },
      account: {
        data: {
          userId: 'fake-user',
          globalId: null,
          nickname: 'Test account',
          status: '',
          region: '',
          userLevel: 0,
          userLevelName: 'Ultra',
          domain: 0,
          domainName: '',
          goodsVersion: 2,
          username: null,
          email: null,
          bio: null,
          avatar: null,
          phone: null,
          createdTime: null,
          lastLoginTime: null,
        },
      },
      accountError: null,
    });
  });

  const saved = (await repo.upstreams.getById(record.id))!;
  expect(saved.state).toMatchObject({
    usageProbe: { observation: { data: quota }, error: null },
    accountProbe: { observation: { data: { userLevelName: 'Ultra' } }, error: null },
  });
  expect(await repo.upstreamMetrics.listAll()).toHaveLength(2);
  expect(kimiCodeControlPlaneRegistration.serializeRedacted(serializeBase(saved), saved, [])).toMatchObject({
    kind: 'kimi-code',
    config: { region: 'china', apiKeySet: true },
    state: saved.state,
  });
});

test('Kimi Code action requires full upstream access and exposes quota failures', async () => {
  const { adminSession, apiKey } = await setupAppTest({ upstream: null });
  const app = createApp();

  const unauthorized = await app.request('/api/upstreams/kimi-code/usage', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey.key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ record: draft() }),
  });
  expect(unauthorized.status).toBe(403);

  const wrongKind = await app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: { ...draft(), kind: 'custom' } }));
  expect(wrongKind.status).toBe(400);

  await withMockedFetch(
    request => request.url.endsWith('/usages') ? new Response('invalid authentication', { status: 401 }) : Response.json(profile),
    async () => {
      const failed = await app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: draft() }));
      expect(failed.status).toBe(502);
      expect(await failed.json()).toMatchObject({ error: expect.stringContaining('401') });
    },
  );
});

test('quota action accepts monthly ratio pools served alongside top-level usage counters without limit_7d', async () => {
  const { adminSession, repo } = await setupAppTest({ upstream: null });
  const app = createApp();
  const record = kimiRecord();
  await saveUpstreamForTest(repo.upstreams, record);

  const body = {
    ...quota,
    usage: { limit: '100', used: '30', remaining: '70', resetTime: '2026-12-08T00:00:00Z' },
  };
  await withMockedFetch(request => Response.json(request.url.endsWith('/usages') ? body : profile), async () => {
    const response = await app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: fullEnvelope(record) }));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ observation: { data: body }, accountError: null });
  });

  const saved = (await repo.upstreams.getById(record.id))!;
  expect(saved.state).toMatchObject({ usageProbe: { observation: { data: body }, error: null } });
  expect(await repo.upstreamMetrics.listAll()).toHaveLength(2);
});

test.each([false, true])('a saved-id draft key returns its own readings without persisting outcomes (failure=%s)', async fail => {
  const { adminSession, repo } = await setupAppTest({ upstream: null });
  const app = createApp();
  const record = kimiRecord();
  await saveUpstreamForTest(repo.upstreams, record);
  const saved = (await repo.upstreams.getById(record.id))!;
  const edited = { ...fullEnvelope(saved), config: { ...config, apiKey: 'sk-kimi-fake-unsaved-key' } };

  await withMockedFetch(request => {
    expect(request.headers.get('authorization')).toBe(`Bearer ${edited.config.apiKey}`);
    return fail ? new Response('draft key rejected', { status: 401 }) : Response.json(request.url.endsWith('/usages') ? quota : profile);
  }, async () => {
    const response = await app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: edited }));
    expect(response.status).toBe(fail ? 502 : 200);
    if (!fail) {
      expect(await response.json()).toMatchObject({
        observation: { data: quota },
        account: { data: { userId: profile.user_id } },
      });
    }
  });

  expect(await repo.upstreams.getById(record.id)).toEqual(saved);
  expect(await repo.upstreamMetrics.listAll()).toEqual([]);
});

test.each([
  { fail: false, restore: false },
  { fail: true, restore: false },
  { fail: false, restore: true },
])('a key rotation discards in-flight probe outcomes (failure=$fail, restored=$restore)', async ({ fail, restore }) => {
  const { adminSession, repo } = await setupAppTest({ upstream: null });
  const app = createApp();
  const record = kimiRecord();
  await saveUpstreamForTest(repo.upstreams, record);
  const releases: Array<() => void> = [];

  await withMockedFetch(request => new Promise(resolve => {
    expect(request.headers.get('authorization')).toBe(`Bearer ${config.apiKey}`);
    releases.push(() => resolve(
      fail ? new Response('old key rejected', { status: 401 }) : Response.json(request.url.endsWith('/usages') ? quota : profile),
    ));
  }), async () => {
    const pending = app.request('/api/upstreams/kimi-code/usage', authed(adminSession, { record: fullEnvelope(record) }));
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    const storedBeforeRotate = (await repo.upstreams.getById(record.id))!;
    const rotatedConfig = { ...config, apiKey: 'sk-kimi-fake-rotated-key' };
    expect(kimiCodeControlPlaneRegistration.stateSurvivesConfigChange!(storedBeforeRotate.config, rotatedConfig)).toBe(false);
    const rotated = await repo.upstreams.replace({
      previous: storedBeforeRotate,
      upstream: { ...storedBeforeRotate, config: rotatedConfig, state: null },
    });
    expect(rotated).not.toBeNull();

    if (restore) {
      expect(kimiCodeControlPlaneRegistration.stateSurvivesConfigChange!(rotated!.config, config)).toBe(false);
      const restored = await repo.upstreams.replace({
        previous: rotated!,
        upstream: { ...rotated!, config, state: null },
      });
      expect(restored).not.toBeNull();
    }

    expect((await repo.upstreams.getById(record.id))?.state).toBeNull();
    releases.forEach(release => release());
    expect((await pending).status).toBe(fail ? 502 : 200);
    expect((await repo.upstreams.getById(record.id))?.state).toBeNull();
  });

  expect(await repo.upstreamMetrics.listAll()).toEqual([]);
});
