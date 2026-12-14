import { test } from 'vitest';

import { copilotControlPlaneRegistration } from '../src/index.ts';
import { getRepo } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest, seedModelsCache } from '@floway-dev/gateway-repo/testing';
import { flushBackground, MOCKED_FETCH_EGRESS, setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { directFetcher } from '@floway-dev/http';
import {
  assertEquals,
  assertStringIncludes,
  jsonResponse,
  withMockedFetch,
} from '@floway-dev/test-utils';
import { createUpstreamRuntimeRepo, type UpstreamRecord } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';
import type { SerializedUpstreamRecordBase, UpstreamChange } from '@floway-dev/upstream-control-plane';
import { createVendorControlPlaneRouteTestApp } from '@floway-dev/upstream-control-plane/testing';

const timestamp = '2026-04-29T00:00:00.000Z';

const githubUser = {
  id: 777,
  login: 'octo-auth',
  name: 'Octo Auth',
  avatar_url: 'https://example.com/octo-auth.png',
};

const githubAccessToken = (accessToken: string) => ({
  access_token: accessToken,
  token_type: 'bearer',
  scope: 'read:user',
});

const copilotModels = (models: Array<{ id: string; supported_endpoints?: string[] }>) => ({
  object: 'list',
  data: models.map(model => ({
    id: model.id,
    name: model.id,
    version: '1',
    supported_endpoints: model.supported_endpoints ?? [],
    capabilities: { type: 'chat', limits: {} },
  })),
});

const buildCopilotRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_copilot_test',
  kind: 'copilot',
  name: 'Copilot Upstream',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: timestamp,
  updatedAt: timestamp,
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: MOCKED_FETCH_EGRESS,
  modelPrefix: null,
  hue: 210,
  config: {
    githubHost: 'github.com',
    githubToken: 'ghu_old',
    user: githubUser,
  },
  state: null,
  ...overrides,
});

const serializeBase = (record: UpstreamRecord): SerializedUpstreamRecordBase => ({
  id: record.id,
  name: record.name,
  enabled: record.enabled,
  usage_refresh_interval_minutes: record.usageRefreshIntervalMinutes,
  sort_order: record.sortOrder,
  created_at: record.createdAt,
  updated_at: record.updatedAt,
  option_overrides: record.optionOverrides,
  option_defaults: copilotControlPlaneRegistration.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const envelopeFromRecord = (record: UpstreamRecord): Record<string, unknown> =>
  copilotControlPlaneRegistration.serializeFull(serializeBase(record), record, []) as unknown as Record<string, unknown>;

const fullUpstreamActionError = async (subject: { isAdmin: boolean }, upstreamId: string) => {
  if (upstreamId === '') {
    return subject.isAdmin ? null : { status: 403 as const, error: 'Creating upstream credentials requires administrator privileges' };
  }
  const existing = await getRepo().upstreams.getById(upstreamId);
  if (existing === null) return { status: 404 as const, error: 'Upstream not found' };
  return subject.isAdmin ? null : { status: 403 as const, error: 'Full upstream access required' };
};

// The blueprint envelope shape the SPA sends when the operator has not yet
// saved a Copilot row. Matches `serializeBlueprint` on the wire.
const copilotBlueprintEnvelope = {
  id: '',
  kind: 'copilot',
  config: { githubHost: 'github.com' },
  state: null,
  proxy_fallback_list: MOCKED_FETCH_EGRESS,
};

const createApp = (options?: Parameters<typeof createVendorControlPlaneRouteTestApp>[1]) =>
  createVendorControlPlaneRouteTestApp(copilotControlPlaneRegistration, {
    fullUpstreamActionError,
    ...options,
  });

test('/api/upstreams/copilot/oauth/device-login/poll returns a config+state patch and identity from the token exchange', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'github.com' && url.pathname === '/login/oauth/access_token') return jsonResponse(githubAccessToken('ghu_new'));
      if (url.hostname === 'api.github.com' && url.pathname === '/user') return jsonResponse(githubUser);
      if (url.hostname === 'api.github.com' && url.pathname === '/copilot_internal/v2/token') {
        return jsonResponse({
          token: 'ct_new',
          expires_at: Math.floor(Date.now() / 1000) + 1500,
          refresh_in: 1200,
          endpoints: { api: 'https://api.enterprise.githubcopilot.com' },
        });
      }
      if (url.hostname === 'api.github.com' && url.pathname === '/copilot_internal/user') {
        return new Response('unavailable', { status: 503 });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await app.request('/api/upstreams/copilot/oauth/device-login/poll', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-floway-session': adminSession,
        },
        body: JSON.stringify({ record: copilotBlueprintEnvelope, deviceCode: 'device' }),
      });

      assertEquals(response.status, 200);
      const body = (await response.json()) as {
        status: string;
        user: { id: number };
        patch: {
          config: { githubToken: string; user: { id: number } };
          state: { copilotToken: { token: string; baseUrl: string } };
        };
      };
      assertEquals(body.status, 'complete');
      assertEquals(body.user.id, githubUser.id);
      // Create-flow returns the raw patch — no DB write happens here; the
      // SPA merges it into the draft and calls POST /api/upstreams to save.
      assertEquals(body.patch.config.githubToken, 'ghu_new');
      assertEquals(body.patch.config.user.id, githubUser.id);
      assertEquals(body.patch.state.copilotToken.token, 'ct_new');
      assertEquals(body.patch.state.copilotToken.baseUrl, 'https://api.enterprise.githubcopilot.com');
    },
  );

  assertEquals(await repo.upstreams.list(), []);
});

test('/api/upstreams/copilot/oauth/device-login/poll rejects a failed token exchange with 502 and no side-effect', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'github.com' && url.pathname === '/login/oauth/access_token') return jsonResponse(githubAccessToken('ghu_no_seat'));
      if (url.hostname === 'api.github.com' && url.pathname === '/user') return jsonResponse(githubUser);
      if (url.hostname === 'api.github.com' && url.pathname === '/copilot_internal/v2/token') return jsonResponse({ message: 'no copilot seat' }, 403);
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await app.request('/api/upstreams/copilot/oauth/device-login/poll', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-floway-session': adminSession,
        },
        body: JSON.stringify({ record: copilotBlueprintEnvelope, deviceCode: 'device' }),
      });

      assertEquals(response.status, 502);
      const body = (await response.json()) as { error: string };
      assertStringIncludes(body.error, 'no copilot seat');
    },
  );

  assertEquals(await repo.upstreams.list(), []);
});

test('/api/upstreams/copilot/oauth/device-login/poll targeted-patches config+state on the row identified by record.id', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const existing = buildCopilotRecord({ id: 'up_existing_copilot', name: 'Pinned Copilot', sortOrder: 9 });
  await saveUpstreamForTest(repo.upstreams, existing);
  const app = createApp();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'github.com' && url.pathname === '/login/oauth/access_token') return jsonResponse(githubAccessToken('ghu_refreshed'));
      if (url.hostname === 'api.github.com' && url.pathname === '/user') return jsonResponse(githubUser);
      if (url.hostname === 'api.github.com' && url.pathname === '/copilot_internal/v2/token') {
        return jsonResponse({
          token: 'ct_refreshed',
          expires_at: Math.floor(Date.now() / 1000) + 1500,
          refresh_in: 1200,
          endpoints: { api: 'https://api.business.githubcopilot.com' },
        });
      }
      if (url.hostname === 'api.github.com' && url.pathname === '/copilot_internal/user') {
        return new Response('unavailable', { status: 503 });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await app.request('/api/upstreams/copilot/oauth/device-login/poll', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-floway-session': adminSession,
        },
        body: JSON.stringify({ record: { ...copilotBlueprintEnvelope, id: 'up_existing_copilot' }, deviceCode: 'device' }),
      });
      assertEquals(response.status, 200);
      const body = (await response.json()) as { status: string; patch: { config: { githubToken: string } } };
      assertEquals(body.status, 'complete');
      assertEquals(body.patch.config.githubToken, 'ghu_refreshed');
      await flushBackground();
    },
  );

  const rows = await repo.upstreams.list();
  assertEquals(rows.length, 1);
  // The row-metadata fields (id, name, sortOrder) survive; only config +
  // state are overwritten by the credential patch.
  assertEquals(rows[0].id, 'up_existing_copilot');
  assertEquals(rows[0].name, 'Pinned Copilot');
  assertEquals(rows[0].sortOrder, 9);
  assertEquals((rows[0].config as Record<string, unknown>).githubToken, 'ghu_refreshed');
  const persistedState = rows[0].state as { copilotToken: { baseUrl: string } | null } | null;
  assertEquals(persistedState?.copilotToken?.baseUrl, 'https://api.business.githubcopilot.com');
});

test('/api/upstreams/copilot/oauth/device-login/poll clears the previous identity state and refreshes the new identity catalog', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const existing = buildCopilotRecord({
    id: 'up_switch_identity',
    state: {
      copilotToken: { token: 'ct_old', expiresAt: Math.floor(Date.now() / 1000) + 1500, baseUrl: 'https://api.githubcopilot.com' },
      seat: { fetchedAt: 1_700_000_000_000, data: { observed_at: timestamp, plan: 'individual', sku: null } },
      quotaSnapshot: {
        fetchedAt: 1_700_000_000_000,
        data: { observed_at: timestamp, reset_at: null, quotas: {} },
      },
    },
  });
  await saveUpstreamForTest(repo.upstreams, existing);
  const storedBefore = (await repo.upstreams.getById(existing.id))!;
  await seedModelsCache(repo.upstreams, existing.id, {
    version: storedBefore.version,
    revision: 1,
    fetchedAt: 1_700_000_000_000,
    models: [stubUpstreamModel({ id: 'old-tenant-model' })],
  });

  const changes: UpstreamChange[] = [];
  const app = createApp({
    saveUpstream: async change => {
      changes.push(change);
      const updated = await repo.upstreams.replace({
        previous: change.previous!,
        upstream: change.next,
      });
      if (updated === null) throw new Error('Concurrent upstream modification');
      change.refreshContext.scheduler((async () => {
        const models = await copilotControlPlaneRegistration.runtime.getModels(updated, {
          fetcher: directFetcher,
          repo: createUpstreamRuntimeRepo(repo),
        });
        await seedModelsCache(repo.upstreams, updated.id, {
          version: updated.version,
          revision: 2,
          fetchedAt: Date.now(),
          models,
        });
      })());
      return updated;
    },
  });

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.origin === 'https://octocorp.ghe.com' && url.pathname === '/login/oauth/access_token') return jsonResponse(githubAccessToken('ghu_ghe'));
      if (url.origin === 'https://api.octocorp.ghe.com' && url.pathname === '/user') return jsonResponse(githubUser);
      if (url.origin === 'https://api.octocorp.ghe.com' && url.pathname === '/copilot_internal/v2/token') {
        return jsonResponse({
          token: 'ct_ghe',
          expires_at: Math.floor(Date.now() / 1000) + 1500,
          refresh_in: 1200,
          endpoints: { api: 'https://api.business.githubcopilot.com' },
        });
      }
      if (url.origin === 'https://api.octocorp.ghe.com' && url.pathname === '/copilot_internal/user') {
        return new Response('unavailable', { status: 503 });
      }
      if (url.hostname === 'update.code.visualstudio.com') return jsonResponse(['1.110.1']);
      if (url.origin === 'https://api.business.githubcopilot.com' && url.pathname === '/models') {
        return jsonResponse(copilotModels([{ id: 'new-tenant-model', supported_endpoints: ['/chat/completions'] }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await app.request('/api/upstreams/copilot/oauth/device-login/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-floway-session': adminSession },
        body: JSON.stringify({
          record: { ...copilotBlueprintEnvelope, id: existing.id, config: { githubHost: 'octocorp.ghe.com' } },
          deviceCode: 'ghe-device',
        }),
      });
      assertEquals(response.status, 200);
      await flushBackground();
    },
  );

  assertEquals(changes.length, 1);
  assertEquals((changes[0]!.previous?.config as Record<string, unknown>).githubHost, 'github.com');
  assertEquals((changes[0]!.next.config as Record<string, unknown>).githubHost, 'octocorp.ghe.com');
  const nextState = changes[0]!.next.state as { seat: unknown; quotaSnapshot: unknown };
  assertEquals(nextState.seat, null);
  assertEquals(nextState.quotaSnapshot, null);

  const after = await repo.upstreams.getById(existing.id);
  assertEquals(after?.modelsCache.lastError, null);
  assertEquals((await repo.upstreamModels.listByUpstream(existing.id)).map(entry => entry.model.id), ['new-tenant-model']);
});

test('mergeConfigPatch rejects direct config edits on a copilot row', () => {
  const existing = buildCopilotRecord();
  let errorMessage = '';
  try {
    copilotControlPlaneRegistration.mergeConfigPatch!(existing, {
      githubHost: 'github.com',
      githubToken: 'ghu_hijack',
      user: { login: 'x', id: 0, avatar_url: '', name: null },
    });
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  }
  assertEquals(errorMessage.toLowerCase().includes('copilot'), true);
});

// The passive header path refuses to write an empty snapshot so a good
// reading survives; the operator refresh has to honour the same contract, or
// pressing Refresh against a body on the pre-2026-06 shape — which carries no
// `quota_snapshots` — would erase what the headers harvested.
test('POST /api/upstreams/copilot/quota leaves the stored snapshot alone when the body reports no buckets', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const record = buildCopilotRecord({ id: 'up_copilot_quota' });
  await saveUpstreamForTest(repo.upstreams, record);
  const harvested = {
    fetchedAt: 1_700_000_000_000,
    data: {
      observed_at: '2026-08-01T00:00:00.000Z',
      reset_at: '2026-09-01T00:00:00.000Z',
      quotas: {
        chat: {
          entitlement: 50,
          overage_count: 0,
          overage_permitted: false,
          percent_remaining: 80,
          quota_remaining: 40,
          unlimited: false,
        },
      },
    },
  };
  await repo.upstreams.saveState(
    record.id,
    current => ({ ...(current as Record<string, unknown>), quotaSnapshot: harvested }),
  );

  const stored = (await repo.upstreams.getById(record.id))!;
  const envelope = envelopeFromRecord(stored);
  const app = createApp();
  await withMockedFetch(
    async (request: Request) => {
      if (request.url === 'https://api.github.com/copilot_internal/user') {
        return jsonResponse({
          access_type_sku: 'free_limited_copilot',
          copilot_plan: 'individual',
          limited_user_quotas: { chat: 500, completions: 3876 },
          monthly_quotas: { chat: 500, completions: 4000 },
        });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const resp = await app.request('/api/upstreams/copilot/quota', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-floway-session': adminSession,
        },
        body: JSON.stringify({ record: envelope }),
      });
      assertEquals(resp.status, 200);
      assertEquals(await resp.json(), null);
    },
  );

  const after = await repo.upstreams.getById(record.id);
  assertEquals((after?.state as { quotaSnapshot: unknown }).quotaSnapshot, harvested);
});

test('serializeRedacted redacts Copilot GitHub token inside config and exposes the state baseUrl', () => {
  const record = buildCopilotRecord({
    config: {
      githubHost: 'github.com',
      githubToken: 'ghu_secret',
      user: {
        id: 100,
        login: 'octo',
        name: null,
        avatar_url: 'https://example.com/avatar.png',
      },
    },
    state: {
      copilotToken: { token: 'tok-secret', expiresAt: 4102444800, baseUrl: 'https://api.enterprise.githubcopilot.com' },
    },
  });
  const result = copilotControlPlaneRegistration.serializeRedacted(serializeBase(record), record, []);
  assertEquals(result.kind, 'copilot');
  if (result.state === null) throw new Error('Expected a Copilot response with state');
  assertEquals('githubToken' in result.config, false);
  assertEquals(result.config.githubTokenSet, true);
  assertEquals('accountType' in result.config, false);
  assertEquals(result.config.user, {
    id: 100,
    login: 'octo',
    name: null,
    avatar_url: 'https://example.com/avatar.png',
  });
  // baseUrl surfaces; bearer token and expiry stay server-side.
  assertEquals(result.state.copilotToken, { baseUrl: 'https://api.enterprise.githubcopilot.com' });
});
