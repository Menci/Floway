import { test } from 'vitest';

import { claudeCodeControlPlaneRegistration } from '../src/index.ts';
import { getRepo, type StoredUpstreamRecord } from '@floway-dev/gateway-repo';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { MOCKED_FETCH_EGRESS, setupAppTest } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import type { UpstreamRecord } from '@floway-dev/upstream';
import type { BlueprintUpstreamRecordBase, SerializedUpstreamRecordBase } from '@floway-dev/upstream-control-plane';
import { createVendorControlPlaneRouteTestApp } from '@floway-dev/upstream-control-plane/testing';

const timestamp = '2026-04-29T00:00:00.000Z';

const buildClaudeCodeRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: 'up_claude_code_test',
  kind: 'claude-code',
  name: 'Claude Code',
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
  config: { accounts: [] },
  state: { accounts: [] },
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
  option_defaults: claudeCodeControlPlaneRegistration.runtime.defaultOptions,
  disabled_public_model_ids: [...record.disabledPublicModelIds],
  proxy_fallback_list: [...record.proxyFallbackList],
  model_prefix: record.modelPrefix,
  hue: record.hue,
});

const blueprintEnvelope = (): Record<string, unknown> => {
  const { hue: _hue, ...base }: BlueprintUpstreamRecordBase & { hue: number } = serializeBase(buildClaudeCodeRecord({ id: '', name: '' }));
  return {
    ...claudeCodeControlPlaneRegistration.serializeBlueprint(base),
    proxy_fallback_list: MOCKED_FETCH_EGRESS,
  };
};

const envelopeFromRecord = (record: UpstreamRecord): Record<string, unknown> =>
  claudeCodeControlPlaneRegistration.serializeFull(serializeBase(record), record, []) as unknown as Record<string, unknown>;

const fullUpstreamActionError = async (subject: { isAdmin: boolean }, upstreamId: string) => {
  if (upstreamId === '') {
    return subject.isAdmin ? null : { status: 403 as const, error: 'Creating upstream credentials requires administrator privileges' };
  }
  const existing = await getRepo().upstreams.getById(upstreamId);
  if (existing === null) return { status: 404 as const, error: 'Upstream not found' };
  return subject.isAdmin ? null : { status: 403 as const, error: 'Full upstream access required' };
};

const createApp = () =>
  createVendorControlPlaneRouteTestApp(claudeCodeControlPlaneRegistration, { fullUpstreamActionError });

const authed = (adminSession: string, body: unknown): RequestInit => ({
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-floway-session': adminSession,
  },
  body: JSON.stringify(body),
});

const claudeCodeProfileBody = {
  account: { uuid: 'acc-uuid-1', email: 'alice@example.com' },
  organization: { uuid: 'org-uuid-1', organization_type: 'claude_max', rate_limit_tier: 'default_claude_max_20x' },
};

const claudeCodeCredentialsJson = () => JSON.stringify({
  claudeAiOauth: {
    accessToken: 'cli_at',
    refreshToken: 'cli_rt',
    expiresAt: Date.now() + 3_600_000,
    subscriptionType: 'max',
    rateLimitTier: 'default_claude_max_20x',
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

const createClaudeCodeUpstreamViaExchange = async (
  app: ReturnType<typeof createApp>,
  adminSession: string,
): Promise<{ id: string }> => {
  const exchange = await withMockedFetch(
    () => jsonResponse(claudeCodeProfileBody),
    async () => await app.request('/api/upstreams/claude-code/oauth/exchange', authed(adminSession, {
      record: blueprintEnvelope(),
      credentials_json: claudeCodeCredentialsJson(),
    })),
  );
  if (exchange.status !== 200) throw new Error(`claude-code exchange failed: ${exchange.status} ${await exchange.text()}`);
  const { patch } = (await exchange.json()) as { patch: { config: unknown; state: unknown } };
  const record = buildClaudeCodeRecord({
    config: patch.config,
    state: claudeCodeControlPlaneRegistration.validateCreateState!(patch.state),
  });
  const normalized = { ...record, config: claudeCodeControlPlaneRegistration.normalizeConfig(record) };
  await saveUpstreamForTest(getRepo().upstreams, normalized);
  return { id: normalized.id };
};

// The edit form's in-progress proxy_fallback_list travels on the action
// envelope and must win over the persisted list.
test('POST /api/upstreams/claude-code/oauth/refresh honors the record.proxy_fallback_list over the persisted list', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();

  // Stash a real proxy id so the persisted list has a non-direct entry; the
  // envelope below points at a different (unknown) id, so a 400 from the
  // route proves the envelope's list won — not the persisted row.
  await repo.proxies.insert({ id: 'p_real', name: 'Real', url: 'socks5://198.51.100.10:1080', dialTimeoutSeconds: null });

  const created = await createClaudeCodeUpstreamViaExchange(app, adminSession);
  await saveUpstreamForTest(repo.upstreams, { ...(await getRecord(repo, created.id)), proxyFallbackList: [{ id: 'p_real' }] });

  const envelope = envelopeFromRecord(await getRecord(repo, created.id));
  envelope.proxy_fallback_list = [{ id: 'p_unknown' }];
  const resp = await app.request('/api/upstreams/claude-code/oauth/refresh', authed(adminSession, { record: envelope }));
  assertEquals(resp.status, 400);
  const body = (await resp.json()) as { error: string };
  assertEquals(body.error.toLowerCase().includes('unknown proxy id'), true);
});

const usageProbeBody = {
  five_hour: { utilization: 0.42, resets_at: '2026-06-19T20:00:00Z' },
  seven_day: { utilization: 0.10, resets_at: '2026-06-25T18:00:00Z' },
  seven_day_sonnet: { utilization: 0.05, resets_at: '2026-06-25T18:00:00Z' },
};

test('POST /api/upstreams/claude-code/probe returns Anthropic body verbatim and persists into state', async () => {
  const { repo, adminSession } = await setupAppTest({ upstream: null });
  const app = createApp();
  const created = await createClaudeCodeUpstreamViaExchange(app, adminSession);

  await withMockedFetch(
    async (request: Request) => {
      if (request.url === 'https://api.anthropic.com/api/oauth/usage') {
        assertEquals(request.headers.get('authorization'), 'Bearer cli_at');
        assertEquals(request.headers.get('anthropic-beta'), 'oauth-2025-04-20');
        return jsonResponse(usageProbeBody);
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const resp = await app.request('/api/upstreams/claude-code/probe', authed(adminSession, {
        record: envelopeFromRecord(await getRecord(repo, created.id)),
      }));
      assertEquals(resp.status, 200);
      const body = (await resp.json()) as {
        fetched_at: string;
        body: Record<string, unknown>;
        patch: {
          state: {
            accounts: Array<{
              refreshToken: string;
              accessToken?: { token: string };
              usageProbeSnapshot?: { data: Record<string, unknown> };
            }>;
          };
        };
      };
      assertEquals(typeof body.fetched_at, 'string');
      assertEquals(body.body, usageProbeBody);
      // The patch's state slot MUST be a full account slice, not a partial
      // `{ usageProbeSnapshot }`; frontend applyPatch does whole-slot
      // replacement and a partial would clobber refreshToken/accessToken.
      assertEquals(body.patch.state.accounts[0].refreshToken, 'cli_rt');
      assertEquals(body.patch.state.accounts[0].accessToken?.token, 'cli_at');
      assertEquals(body.patch.state.accounts[0].usageProbeSnapshot?.data, usageProbeBody);
    },
  );

  const stored = await repo.upstreams.getById(created.id);
  const storedState = stored?.state as {
    accounts: Array<{ usageProbeSnapshot: { fetchedAt: number; data: Record<string, unknown> } | null }>;
  };
  assertEquals(storedState.accounts[0].usageProbeSnapshot?.data, usageProbeBody);
  assertEquals(typeof storedState.accounts[0].usageProbeSnapshot?.fetchedAt, 'number');
});
