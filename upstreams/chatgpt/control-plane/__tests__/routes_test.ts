import { describe, expect, test } from 'vitest';

import { chatgptControlPlaneRegistration } from '../src/index.ts';
import { chatgptImportExchangeBody } from '../src/routes.ts';
import { getRepo, type StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { MOCKED_FETCH_EGRESS, setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';
import type { BlueprintUpstreamRecordBase, SerializedUpstreamRecordBase } from '@floway-dev/upstream-control-plane';
import { createVendorControlPlaneRouteTestApp } from '@floway-dev/upstream-control-plane/testing';

const timestamp = '2026-04-29T00:00:00.000Z';

const buildChatGPTRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_chatgpt_test',
  kind: 'chatgpt',
  name: 'ChatGPT',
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
    accounts: [{ email: 'a@example.com', chatgptAccountId: 'account', chatgptUserId: 'user', planType: 'plus' }],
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
  option_defaults: chatgptControlPlaneRegistration.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const blueprintEnvelope = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
  const { hue: _hue, ...base }: BlueprintUpstreamRecordBase & { hue: number } = serializeBase(buildChatGPTRecord({ id: '', name: '' }));
  return {
    ...chatgptControlPlaneRegistration.serializeBlueprint(base),
    proxy_fallback_list: MOCKED_FETCH_EGRESS,
    ...overrides,
  };
};

const envelopeFromRecord = (record: UpstreamRecord): Record<string, unknown> =>
  chatgptControlPlaneRegistration.serializeFull(serializeBase(record), record, []) as unknown as Record<string, unknown>;

const fullUpstreamActionError = async (subject: { isAdmin: boolean }, upstreamId: string) => {
  if (upstreamId === '') {
    return subject.isAdmin ? null : { status: 403 as const, error: 'Creating upstream credentials requires administrator privileges' };
  }
  const existing = await getRepo().upstreams.getById(upstreamId);
  if (existing === null) return { status: 404 as const, error: 'Upstream not found' };
  return subject.isAdmin ? null : { status: 403 as const, error: 'Full upstream access required' };
};

const createApp = () =>
  createVendorControlPlaneRouteTestApp(chatgptControlPlaneRegistration, { fullUpstreamActionError });

const authed = (adminSession: string, body: unknown): RequestInit => ({
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-floway-session': adminSession,
  },
  body: JSON.stringify(body),
});

// The auth.json import path lets us drive the OAuth ingestion deterministically
// without mocking the token-exchange roundtrip: parseChatGPTTokenClaims decodes
// the id_token JWT directly. Build a fake JWT that carries the identity claims
// the production parser requires.
const encodeBase64Url = (input: string): string =>
  btoa(input).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const fakeIdToken = (claims: Record<string, unknown>): string => {
  const header = encodeBase64Url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = encodeBase64Url(JSON.stringify({
    'https://api.openai.com/auth': {
      chatgpt_account_id: 'acc_test',
      chatgpt_user_id: 'usr_test',
      chatgpt_plan_type: 'plus',
    },
    'https://api.openai.com/profile': { email: 'alice@example.com' },
    ...claims,
  }));
  return `${header}.${payload}.fake-signature`;
};

const chatgptJsonImport = (overrides: Record<string, unknown> = {}) => ({
  json: {
    raw_json: JSON.stringify({
      tokens: {
        access_token: 'at_test',
        refresh_token: 'rt_test',
        id_token: fakeIdToken({}),
      },
      ...overrides,
    }),
    source_index: 0,
  },
});

const getRecord = async (
  repo: { upstreams: { getById: (id: string) => Promise<StoredUpstreamRecord | null> } },
  id: string,
): Promise<StoredUpstreamRecord> => {
  const record = await repo.upstreams.getById(id);
  if (!record) throw new Error(`Expected upstream ${id} to exist`);
  return record;
};

const createChatGPTUpstreamViaExchange = async (
  app: ReturnType<typeof createApp>,
  adminSession: string,
  overrides: Record<string, unknown> = {},
): Promise<{ id: string }> => {
  const exchange = await app.request('/api/upstreams/chatgpt/import/exchange', authed(adminSession, {
    record: blueprintEnvelope(),
    json: chatgptJsonImport(overrides).json,
  }));
  if (exchange.status !== 200) throw new Error(`ChatGPT exchange failed: ${exchange.status} ${await exchange.text()}`);
  const { patch } = (await exchange.json()) as { patch: { config: unknown; state: unknown } };
  const record = buildChatGPTRecord({
    config: patch.config,
    state: chatgptControlPlaneRegistration.validateCreateState!(patch.state),
  });
  const normalized = { ...record, config: chatgptControlPlaneRegistration.normalizeConfig(record) };
  await saveUpstreamForTest(getRepo().upstreams, normalized);
  return { id: normalized.id };
};

test('POST /api/upstreams/chatgpt/oauth/refresh flips the row to refresh_failed when OAuth rejects the refresh_token', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();
  const created = await createChatGPTUpstreamViaExchange(app, adminSession);

  await withMockedFetch(
    () => new Response(
      JSON.stringify({ error: { code: 'invalid_grant', message: 'Your refresh token has already been used to generate a new access token.' } }),
      { status: 400, headers: { 'content-type': 'application/json' } },
    ),
    async () => {
      const resp = await app.request('/api/upstreams/chatgpt/oauth/refresh', authed(adminSession, {
        record: envelopeFromRecord(await getRecord(repo, created.id)),
      }));
      // 400, not 502: the upstream answered — it's the stored credential
      // that's dead. Not 401 either, since the dashboard's auth client
      // treats any 401 as a logout signal.
      assertEquals(resp.status, 400);
    },
  );

  const stored = await repo.upstreams.getById(created.id);
  const storedState = stored?.state as { accounts: Array<{ state: string; state_message?: string }> };
  assertEquals(storedState.accounts[0].state, 'refresh_failed');
  assertEquals(typeof storedState.accounts[0].state_message, 'string');
});

test('POST /api/upstreams/chatgpt/reset-credits refreshes once after a definite upstream 401', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();
  const created = await createChatGPTUpstreamViaExchange(app, adminSession);
  let listAttempts = 0;

  await withMockedFetch(
    request => {
      const path = new URL(request.url).pathname;
      if (path === '/backend-api/wham/rate-limit-reset-credits') {
        listAttempts += 1;
        if (listAttempts === 1) return new Response('expired', { status: 401 });
        assertEquals(request.headers.get('authorization'), 'Bearer at_rotated');
        return jsonResponse({ available_count: 0, credits: [] });
      }
      if (path === '/oauth/token') {
        return jsonResponse({
          access_token: 'at_rotated',
          refresh_token: 'rt_rotated',
          id_token: fakeIdToken({}),
          expires_in: 3600,
        });
      }
      throw new Error(`unexpected ChatGPT request to ${path}`);
    },
    async () => {
      const resp = await app.request('/api/upstreams/chatgpt/reset-credits', authed(adminSession, {
        record: envelopeFromRecord(await getRecord(repo, created.id)),
      }));
      assertEquals(resp.status, 200);
      assertEquals(listAttempts, 2);
    },
  );
  const updated = await getRecord(repo, created.id);
  const updatedState = updated.state as { accounts: Array<{ refresh_token: string }> };
  assertEquals(updatedState.accounts[0].refresh_token, 'rt_rotated');
});

test('POST /api/upstreams/chatgpt/reset-credits/consume sends the stable key and invalidates stale quota', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();
  const created = await createChatGPTUpstreamViaExchange(app, adminSession, {
    tokens: {
      access_token: 'at_test',
      refresh_token: 'rt_test',
      id_token: fakeIdToken({}),
      expires_at: '2100-01-01T00:00:00Z',
    },
  });
  const stored = await getRecord(repo, created.id);
  const state = stored.state as { accounts: Array<Record<string, unknown>> };
  await repo.upstreams.saveState(created.id, current => ({
    ...(current as Record<string, unknown>),
    accounts: state.accounts.map(account => ({
      ...account,
      quotaSnapshot: {
        codex: { fetchedAt: Date.now(), data: { observed_at: '2026-06-17T00:00:00Z', primary_used_percent: 100 } },
      },
    })),
  }));

  const paths: string[] = [];
  await withMockedFetch(
    async request => {
      const path = new URL(request.url).pathname;
      paths.push(path);
      if (path.endsWith('/consume')) {
        assertEquals(await request.json(), { redeem_request_id: 'redeem-stable', credit_id: 'credit-1' });
        return jsonResponse({ code: 'reset', windows_reset: 2 });
      }
      return jsonResponse({ available_count: 0, credits: [] });
    },
    async () => {
      const resp = await app.request('/api/upstreams/chatgpt/reset-credits/consume', authed(adminSession, {
        record: envelopeFromRecord(await getRecord(repo, created.id)),
        credit_id: 'credit-1',
        idempotency_key: 'redeem-stable',
      }));
      assertEquals(resp.status, 200);
      const body = await resp.json() as {
        outcome: { code: string };
        reset_credits: { available_count: number };
        refresh_error: string | null;
      };
      assertEquals(body, {
        outcome: { code: 'reset' },
        reset_credits: { available_count: 0, credits: [] },
        refresh_error: null,
      });
    },
  );
  assertEquals(paths, [
    '/backend-api/wham/rate-limit-reset-credits/consume',
    '/backend-api/wham/rate-limit-reset-credits',
  ]);
  const updated = await getRecord(repo, created.id);
  const updatedState = updated.state as { accounts: Array<{ quotaSnapshot: unknown }> };
  assertEquals(updatedState.accounts[0].quotaSnapshot, null);
});

// Only the callback source talks to auth.openai.com, so only its egress chain
// has to resolve. A pasted document is parsed locally and must import even
// when the draft names a proxy that no longer exists.
test('POST /api/upstreams/chatgpt/import/exchange imports a pasted document without resolving egress', async () => {
  const { adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();

  const resp = await app.request(
    '/api/upstreams/chatgpt/import/exchange',
    authed(adminSession, {
      record: blueprintEnvelope({ proxy_fallback_list: [{ id: 'p_unknown' }] }),
      ...chatgptJsonImport(),
    }),
  );
  assertEquals(resp.status, 200);
});

test('serializeRedacted exposes ChatGPT capability and bearer timing without the bearer', () => {
  const record = buildChatGPTRecord({
    config: {
      accounts: [{ email: null, chatgptAccountId: null, chatgptUserId: null, planType: null }],
    },
    state: {
      accounts: [{
        chatgptAccountId: null,
        refresh_token: null,
        state: 'active',
        state_updated_at: timestamp,
        openaiDeviceId: 'device',
        accessToken: { token: 'bearer-secret', expiresAt: null, refreshedAt: timestamp },
        quotaSnapshot: null,
      }],
    },
  });
  const result = chatgptControlPlaneRegistration.serializeRedacted(serializeBase(record), record, []);
  const configAccount = result.config.accounts[0];
  const account = result.state.accounts[0];
  assertEquals(configAccount.chatgptAccountId, null);
  assertEquals(account.chatgptAccountId, null);
  assertEquals(account.refresh_token_set, false);
  assertEquals(account.accessToken, { expiresAt: null, refreshedAt: timestamp });
  assertEquals(JSON.stringify(result).includes('bearer-secret'), false);
});

describe('ChatGPT import schemas', () => {
  const record = { id: '', kind: 'chatgpt', config: { accounts: [] }, state: { accounts: [] } };

  test('accepts exactly one import source', () => {
    expect(chatgptImportExchangeBody.safeParse({ record, manual: { access_token: 'opaque' } }).success).toBe(true);
    expect(chatgptImportExchangeBody.safeParse({ record }).success).toBe(false);
    expect(chatgptImportExchangeBody.safeParse({
      record,
      json: { raw_json: '{}', source_index: 0 },
      manual: { access_token: 'opaque' },
    }).success).toBe(false);
  });
});
