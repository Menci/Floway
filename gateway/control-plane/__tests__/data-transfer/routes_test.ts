import { Hono } from 'hono';
import { describe, expect, test, vi } from 'vitest';

import { createDataTransferRoutes } from '../../src/data-transfer/routes.ts';
import { EXPORT_VERSION, exportQuery, importBody } from '../../src/schemas.ts';
import { testPluginManager, testUpstreamRegistry, installTestUpstreamRegistrations, upstreamRecordToFullJson } from '../test-utils/app.ts';
import type { PerformanceMetricsRecord, WebSearchUsageRecord, UsageRecord } from '@floway-dev/gateway-contracts';
import { initDumpBroker, initDumpStore } from '@floway-dev/gateway-dump';
import { installDumpStubs } from '@floway-dev/gateway-dump/testing';
import { chargeUserQuota, initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import type {
  ApiKey,
  ExternalIdentity,
  QuotaRecord,
  Repo,
  SingleSignOnSettings,
  StoredOpenAIResponsesItem,
  StoredUpstreamRecord,
  User,
} from '@floway-dev/gateway-repo';
import {
  InMemoryRepo,
  TEST_PROXY_DIAL_BACKOFF_POLICY,
  createSqliteTestDb,
  saveUpstreamForTest,
  tokenUsageMetrics,
  type GroupWithMembers,
} from '@floway-dev/gateway-repo/testing';
import { zValidator } from '@floway-dev/gateway-runtime';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import { assertEquals } from '@floway-dev/test-utils';

const { exportData, importData } = createDataTransferRoutes(testUpstreamRegistry, testPluginManager);

const KEY_A: ApiKey = {
  id: 'key-a',
  userId: 1,
  name: 'Alice',
  key: 'raw-a',
  serverSecret: '11'.repeat(32),
  createdAt: '2026-01-01T00:00:00.000Z',
  lastUsedAt: '2026-01-02T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
};

const KEY_B: ApiKey = {
  id: 'key-b',
  userId: 1,
  name: 'Bob',
  key: 'raw-b',
  serverSecret: '22'.repeat(32),
  createdAt: '2026-02-01T00:00:00.000Z',
  upstreamIds: null,
  enabled: true,
  deletedAt: null,
  dumpRetentionSeconds: null,
};

const SINGLE_SIGN_ON_OFF: SingleSignOnSettings = {
  enabled: false, providerName: 'SSO', issuer: '', clientId: '', clientSecret: '', scopes: 'openid profile email', defaultGroupIds: [], sessionTtlHours: 168,
};

const SEED_ADMIN: User = {
  id: 1,
  username: 'admin',
  email: null,
  passwordHash: null,
  isAdmin: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  deletedAt: null,
};

const USER_BOB: User = {
  id: 2,
  username: 'bob',
  email: 'bob@example.com',
  passwordHash: 'pbkdf2-sha256$600000$c2FsdA==$aGFzaA==',
  isAdmin: false,
  createdAt: '2026-02-01T00:00:00.000Z',
  deletedAt: null,
};

const BOUND_BOB: User = { ...USER_BOB, passwordHash: null };

const BOB_IDENTITY: ExternalIdentity = {
  issuer: 'https://sso.example.com/application/o/floway/',
  subject: 'bob-subject',
  userId: USER_BOB.id,
  providerUsername: 'bob@example.com',
  idTokenClaims: {
    iss: 'https://sso.example.com/application/o/floway/',
    sub: 'bob-subject',
    preferred_username: 'bob@example.com',
    email: 'bob@example.com',
  },
  createdAt: '2026-01-02T00:00:00.000Z',
};

const EMPTY_MODELS_CACHE = { revision: null, fetchedAt: null, lastError: null };

const CUSTOM_UPSTREAM: StoredUpstreamRecord = {
  id: 'up_custom_a',
  kind: 'custom',
  name: 'Custom A',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 10,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: { anthropicMessagesWebSearch: 'shim' },
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  version: 1,
  modelsCache: EMPTY_MODELS_CACHE,
  hue: 210,
  config: {
    baseUrl: 'https://custom.example.com',
    apiKey: 'sk-custom',
    endpoints: { openaiChatCompletions: {}, openaiResponses: {} },
    modelsFetch: { enabled: true, endpoint: '/models' },
  },
  state: null,
};

const COPILOT_UPSTREAM: StoredUpstreamRecord = {
  id: 'up_copilot_a',
  kind: 'copilot',
  name: 'Remote A',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  version: 1,
  modelsCache: EMPTY_MODELS_CACHE,
  hue: 210,
  config: {
    baseUrl: 'https://remote.example.com',
    apiKey: 'sk-remote',
  },
  state: {
    account: 'alice',
    secret: 'rt_alice_v3',
  },
};

const AZURE_MANUAL_MODELS = [
  {
    upstreamModelId: 'gpt-prod',
    publicModelId: 'gpt-public',
    kind: 'generation' as const,
    endpoints: { openaiChatCompletions: {}, openaiResponses: {}, openaiEmbeddings: {} },
  },
  {
    upstreamModelId: 'deepseek-prod',
    kind: 'generation' as const,
    endpoints: { openaiChatCompletions: {} },
  },
];

const AZURE_UPSTREAM: StoredUpstreamRecord = {
  id: 'up_azure_a',
  kind: 'azure',
  name: 'Local A',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 20,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  optionOverrides: {},
  disabledPublicModelIds: ['gpt-public'],
  proxyFallbackList: [],
  modelPrefix: null,
  version: 1,
  modelsCache: EMPTY_MODELS_CACHE,
  hue: 210,
  config: {
    baseUrl: 'https://local.example.com',
    apiKey: 'az-key',
  },
  state: null,
};

const USAGE_1: UsageRecord = {
  keyId: 'key-a',
  model: 'claude-opus-4-7',
  upstream: 'up_copilot_a',
  hour: '2026-01-01T10',
  pricingSelector: { serviceTier: 'fast' },
  requests: 5,
  metrics: tokenUsageMetrics({ input: 1000, output: 500, input_cache_read: 120, input_cache_write: 80 }, null),
};

const USAGE_2: UsageRecord = {
  keyId: 'key-b',
  model: 'gpt-public',
  upstream: 'up_azure_a',
  hour: '2026-01-01T11',
  pricingSelector: {},
  requests: 3,
  metrics: tokenUsageMetrics({ input: 2000, output: 800, input_cache_read: 200, input_cache_write: 50 }, null),
};

const WEB_SEARCH_USAGE_1: WebSearchUsageRecord = {
  backend: 'tavily',
  keyId: 'key-a',
  action: 'search',
  hour: '2026-01-01T10',
  requests: 2,
};

const WEB_SEARCH_USAGE_2: WebSearchUsageRecord = {
  backend: 'microsoft-web-iq',
  keyId: 'key-b',
  action: 'fetch_page',
  hour: '2026-01-01T11',
  requests: 4,
};

const STORED_OPENAI_RESPONSES_ITEM: StoredOpenAIResponsesItem = {
  id: 'msg_producer',
  apiKeyId: 'key-a',
  itemHash: 'stored-content-hash',
  payload: { item: { type: 'message', id: 'msg_producer', role: 'assistant', content: [] } },
  refreshedAt: 1_000,
};

const PERFORMANCE_1: PerformanceMetricsRecord = {
  hour: '2026-01-01T10',
  keyId: 'key-a',
  model: 'claude-opus-4-7',
  upstream: 'up_copilot_a',
  operation: 'chat',
  runtimeLocation: 'SJC',
  requests: 5,
  ttftSamplesOk: 4,
  errorsWithOutput: 0,
  errorsNoOutput: 1,
  neutral: 0,
  tpotSamples: 4,
  ttftMsSum: 1000,
  tpotUsSum: 4000,
  buckets: [
    { metric: 'tpot_us', lower: 1000, upper: 1250, count: 4 },
    { metric: 'ttft_ms', lower: 100, upper: 142, count: 4 },
  ],
};

const PERFORMANCE_2: PerformanceMetricsRecord = {
  hour: '2026-01-01T11',
  keyId: 'key-b',
  model: 'gpt-public',
  upstream: 'up_azure_a',
  operation: 'chat',
  runtimeLocation: 'LOCAL',
  requests: 3,
  ttftSamplesOk: 3,
  errorsWithOutput: 0,
  errorsNoOutput: 0,
  neutral: 0,
  tpotSamples: 3,
  ttftMsSum: 600,
  tpotUsSum: 1500,
  buckets: [
    { metric: 'tpot_us', lower: 500, upper: 625, count: 3 },
    { metric: 'ttft_ms', lower: 200, upper: 284, count: 3 },
  ],
};

const setup = (repo: Repo = new InMemoryRepo()) => {
  installTestUpstreamRegistrations();
  initRepo(repo);
  const app = new Hono();
  app.get('/export', zValidator('query', exportQuery), exportData);
  app.post('/import', zValidator('json', importBody), importData);
  return { repo, app };
};

const doExport = async (app: Hono, includePerformance = false) => {
  const resp = await app.request(includePerformance ? '/export?include_performance=1' : '/export');
  assertEquals(resp.status, 200);
  return (await resp.json()) as Record<string, any>;
};

const doImport = async (app: Hono, mode: string, data: unknown, version: unknown = EXPORT_VERSION) => {
  const resp = await app.request('/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode, version, data }),
  });
  return { status: resp.status, body: (await resp.json()) as Record<string, any> };
};

const latestImportData = (overrides: Record<string, unknown> = {}) => ({
  users: [SEED_ADMIN],
  externalIdentities: [],
  passkeys: [],
  userPreferences: [],
  groups: [],
  accessRecords: [],
  apiKeys: [],
  upstreams: [],
  usage: [],
  searchUsage: [],
  upstreamMetrics: [],
  performanceIncluded: false,
  searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
  siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
  singleSignOn: SINGLE_SIGN_ON_OFF,
  clientSettings: [],
  ...overrides,
});

test('rejects unrepresentable quota balances and settlements before replacing any records', async () => {
  const { app, repo } = setup();
  await repo.users.save(USER_BOB);
  const spentUsd = '1'.repeat(1_001);
  const id = crypto.randomUUID();
  for (const records of [
    { userQuotas: [{ id, userId: SEED_ADMIN.id, upstreamId: null, limitUsd: '10', enforce: true, reset: { kind: 'manual' }, startsAt: 0, spentUsd, unpriced: false }] },
    { usageSettlements: [{ id, keyId: KEY_A.id, upstream: null, timestamp: 0, spentUsd, unpriced: false }] },
  ]) {
    const result = await doImport(app, 'replace', latestImportData({ apiKeys: [KEY_A], ...records }));
    expect(result.status).toBe(400);
    expect(result.body.error).toContain('spentUsd');
    expect(await repo.users.getById(USER_BOB.id)).toEqual(USER_BOB);
  }
});

const transferQuota = (userId: number, upstreamId: string | null): QuotaRecord => ({
  id: crypto.randomUUID(), userId, upstreamId, limitUsd: '10', enforce: true,
  reset: { kind: 'manual' }, startsAt: 0, spentUsd: '0', unpriced: false,
});

test('merge removes quotas only for soft-deleted users', async () => {
  const { app, repo } = setup(new SqlRepo(await createSqliteTestDb()));
  await repo.users.save(USER_BOB);
  const active = transferQuota(SEED_ADMIN.id, null);
  for (const quota of [active, transferQuota(USER_BOB.id, null), transferQuota(USER_BOB.id, 'primary')]) {
    expect(await repo.userQuotas.insert(quota)).toBe(true);
  }
  const users = [SEED_ADMIN, { ...USER_BOB, deletedAt: '2026-12-01T00:00:00Z' }];
  expect((await doImport(app, 'merge', latestImportData({ users }))).status).toBe(200);
  expect(await repo.users.getById(USER_BOB.id)).toBeNull();
  expect(await repo.userQuotas.list()).toEqual([expect.objectContaining(active)]);
});

test('merge retries a concurrent settlement on the same upstream scope and finishes the import', async () => {
  const { app, repo } = setup(new SqlRepo(await createSqliteTestDb()));
  app.onError((error, c) => c.json({ error: error.message }, 500));
  const total = transferQuota(SEED_ADMIN.id, null);
  const scoped = transferQuota(SEED_ADMIN.id, 'primary');
  expect(await repo.userQuotas.insert(total)).toBe(true);
  expect(await repo.userQuotas.insert(scoped)).toBe(true);
  const replace = repo.userQuotas.replaceIfCurrent.bind(repo.userQuotas);
  let staleWrite: boolean | undefined;
  vi.spyOn(repo.userQuotas, 'replaceIfCurrent').mockImplementationOnce(async records => {
    await chargeUserQuota(repo, SEED_ADMIN.id, 'primary', { spentUsd: '1', unpriced: false });
    staleWrite = await replace(records);
    return staleWrite;
  });
  const imported = { ...transferQuota(SEED_ADMIN.id, 'primary'), limitUsd: '25', spentUsd: '3' };
  const result = await doImport(app, 'merge', latestImportData({ userQuotas: [imported], apiKeys: [KEY_A] }));
  expect(staleWrite).toBe(false);
  expect(result).toMatchObject({ status: 200, body: { ok: true } });
  expect(await repo.userQuotas.get(total.id)).toMatchObject({ ...total, spentUsd: '1' });
  expect(await repo.userQuotas.get(scoped.id)).toMatchObject({ ...imported, id: scoped.id });
  expect(await repo.apiKeys.findByRawKey(KEY_A.key)).toMatchObject({ id: KEY_A.id });
});

test('merge never falls back to the total quota if the upstream scope disappears', async () => {
  const { app, repo } = setup();
  const total = transferQuota(SEED_ADMIN.id, null);
  const scoped = transferQuota(SEED_ADMIN.id, 'primary');
  expect(await repo.userQuotas.insert(total)).toBe(true);
  expect(await repo.userQuotas.insert(scoped)).toBe(true);
  const replace = repo.userQuotas.replaceIfCurrent.bind(repo.userQuotas);
  vi.spyOn(repo.userQuotas, 'replaceIfCurrent').mockImplementationOnce(async records => {
    expect(await repo.userQuotas.delete(scoped.id)).toBe(true);
    return await replace(records);
  });
  const result = await doImport(app, 'merge', latestImportData({ userQuotas: [{ ...scoped, limitUsd: '25' }] }));
  expect(result.status).toBe(409);
  expect(await repo.userQuotas.list()).toEqual([expect.objectContaining(total)]);
});

const transferGroup = (id: number, name: string, deletedAt: string | null = null): GroupWithMembers => ({
  id, name, hue: 120, createdAt: '2026-10-16T00:00:00Z', deletedAt, memberIds: [1],
});

describe.each([
  ['memory', () => Promise.resolve(new InMemoryRepo())],
  ['sql', async () => new SqlRepo(await createSqliteTestDb())],
] as const)('group imports (%s)', (_label, makeRepo) => {
  test.each(['replace', 'merge'])('rejects duplicate active group names before any %s writes', async mode => {
    const { app, repo } = setup(await makeRepo());
    await repo.apiKeys.save(KEY_A);
    await repo.groups.restore([transferGroup(1, 'Original')]);
    const before = (await doExport(app)).data;
    const result = await doImport(app, mode, latestImportData({ groups: [transferGroup(2, 'Ops'), transferGroup(3, 'ops')] }));
    expect(result.status).toBe(400);
    expect(result.body.error).toContain('group names');
    expect((await doExport(app)).data).toEqual(before);
  });

  test('rejects a merge conflict with a retained group before changing users or keys', async () => {
    const { app, repo } = setup(await makeRepo());
    await repo.apiKeys.save(KEY_A);
    await repo.groups.restore([transferGroup(1, 'Ops')]);
    const before = (await doExport(app)).data;
    const result = await doImport(app, 'merge', latestImportData({ groups: [transferGroup(2, 'ops')] }));
    expect(result.status).toBe(400);
    expect((await doExport(app)).data).toEqual(before);
  });

  test('rejects duplicate active user emails before any replace or merge writes', async () => {
    const { app, repo } = setup(await makeRepo());
    await repo.users.save(USER_BOB);
    const before = (await doExport(app)).data;

    const intraPayload = await doImport(app, 'replace', latestImportData({
      users: [
        SEED_ADMIN,
        USER_BOB,
        { ...USER_BOB, id: 3, username: 'carol', email: 'BOB@example.com' },
      ],
    }));
    expect(intraPayload.status).toBe(400);
    expect(intraPayload.body.error).toContain('active user emails conflict');
    expect((await doExport(app)).data).toEqual(before);

    const mergeConflict = await doImport(app, 'merge', latestImportData({
      users: [
        SEED_ADMIN,
        { ...USER_BOB, id: 3, username: 'carol', email: 'bob@example.com' },
      ],
    }));
    expect(mergeConflict.status).toBe(400);
    expect(mergeConflict.body.error).toContain('active user emails conflict');
    expect((await doExport(app)).data).toEqual(before);
  });

});

describe('external identity imports', () => {
  const setupBound = async (repo: Repo) => {
    await repo.restoreUsers({ mode: 'merge', users: [SEED_ADMIN, BOUND_BOB], externalIdentities: [BOB_IDENTITY], passkeys: [] });
    return setup(repo);
  };

  test('a replace import drops sessions and bindings the backup does not carry, so its reallocated user id stays unbound', async () => {
    const { app, repo } = await setupBound(new SqlRepo(await createSqliteTestDb()));
    const session = await repo.sessions.create(BOUND_BOB.id, null);
    expect((await doImport(app, 'replace', latestImportData())).status).toBe(200);
    expect(await repo.sessions.getByIdAndTouch(session.id)).toBeNull();
    const successor = await repo.users.createNewUser({ ...USER_BOB, username: 'carol' });
    expect(successor.id).toBe(BOUND_BOB.id);
    expect(await repo.externalIdentities.getByUserId(successor.id)).toBeNull();
  });

  test('a replace import that cannot be written keeps the existing users, bindings, and sessions', async () => {
    const { app, repo } = await setupBound(new SqlRepo(await createSqliteTestDb()));
    const session = await repo.sessions.create(BOUND_BOB.id, null);
    app.onError((_error, c) => c.json({ error: 'write failed' }, 500));
    const sameName = [SEED_ADMIN, { ...USER_BOB, id: 5, email: null }, { ...USER_BOB, id: 6, email: null }];
    expect((await doImport(app, 'replace', latestImportData({ users: sameName }))).status).toBe(500);
    expect(await repo.users.getById(BOUND_BOB.id)).toEqual(BOUND_BOB);
    expect(await repo.externalIdentities.listAll()).toEqual([BOB_IDENTITY]);
    expect(await repo.sessions.getByIdAndTouch(session.id)).not.toBeNull();
  });

  test('a merge accepts a matching binding and adds a new one', async () => {
    const { app, repo } = await setupBound(new InMemoryRepo());
    const dave = { ...BOUND_BOB, id: 7, username: 'dave', email: 'dave@example.com' };
    const externalIdentities = [BOB_IDENTITY, { ...BOB_IDENTITY, subject: 'dave-subject', userId: dave.id }];
    expect((await doImport(app, 'merge', latestImportData({ users: [SEED_ADMIN, BOUND_BOB, dave], externalIdentities }))).status).toBe(200);
    expect(await repo.externalIdentities.listAll()).toEqual(externalIdentities);
  });

  test.each([
    ['merge', 'leaves a bound user unbound', [BOUND_BOB], []],
    ['merge', 'binds a user to another subject', [BOUND_BOB], [{ ...BOB_IDENTITY, subject: 'other' }]],
    ['merge', 'moves a binding to another user', [{ ...BOUND_BOB, id: 9, username: 'moved' }], [{ ...BOB_IDENTITY, userId: 9 }]],
    ['merge', 'binds a local user', [], [{ ...BOB_IDENTITY, subject: 'other', userId: SEED_ADMIN.id }]],
    ['replace', 'has no bindings collection', [BOUND_BOB], undefined],
    ['replace', 'binds a user it does not carry', [], [BOB_IDENTITY]],
    ['replace', 'binds one user twice', [BOUND_BOB], [BOB_IDENTITY, { ...BOB_IDENTITY, subject: 'other' }]],
    ['replace', 'binds two users to one subject', [BOUND_BOB], [BOB_IDENTITY, { ...BOB_IDENTITY, userId: SEED_ADMIN.id }]],
    ['replace', 'gives a bound user a password', [USER_BOB], [BOB_IDENTITY]],
    ['replace', 'has non-object ID token claims', [BOUND_BOB], [{ ...BOB_IDENTITY, idTokenClaims: 'not-an-object' }]],
  ])('a %s import that %s is refused before any write', async (mode, _case, users, externalIdentities) => {
    const { app } = await setupBound(new InMemoryRepo());
    const before = (await doExport(app)).data;
    const result = await doImport(app, mode, latestImportData({ users: [SEED_ADMIN, ...users], externalIdentities }));
    expect(result.status).toBe(400);
    expect(result.body.error).toContain('invalid externalIdentities');
    expect((await doExport(app)).data).toEqual(before);
  });
});

test('single sign-on settings move with a backup, but not without their default groups', async () => {
  const { app, repo } = setup(new SqlRepo(await createSqliteTestDb()));
  const members = await repo.groups.create('Members', 120);
  const engineering = await repo.groups.create('Engineering', 210);
  const singleSignOn = {
    enabled: true, providerName: 'Authentik', issuer: 'https://sso.example.com/', clientId: 'floway-client', clientSecret: 'client-secret',
    scopes: 'openid', defaultGroupIds: [members.id, engineering.id], sessionTtlHours: 12,
  };
  await repo.siteSettings.save({ siteName: null, publicOrigin: 'https://floway.example.com', offloadLargeRequestFields: null });
  await repo.singleSignOn.save(singleSignOn);
  const { data } = await doExport(app);
  expect(data.singleSignOn).toEqual(singleSignOn);

  const restored = setup(new SqlRepo(await createSqliteTestDb()));
  const refused = await doImport(restored.app, 'replace', { ...data, groups: [] });
  expect(refused).toMatchObject({ status: 400, body: { error: expect.stringContaining('invalid singleSignOn') } });
  expect((await doImport(restored.app, 'replace', data)).status).toBe(200);
  expect(await restored.repo.singleSignOn.get()).toEqual(singleSignOn);
  expect(await restored.repo.siteSettings.get()).toMatchObject({ publicOrigin: 'https://floway.example.com' });
});

const EMPTY_ACCESS_TRANSFER = { externalIdentities: [], passkeys: [], groups: [], accessRecords: [] } as const;

test('import rejects any version other than the current one before deleting data', async () => {
  const { app, repo } = setup();
  await repo.apiKeys.save(KEY_A);
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);

  const VERSION_ERROR = `version must be ${EXPORT_VERSION} — older export formats are not supported; re-export from the current deployment`;
  const previousV25 = await doImport(app, 'replace', latestImportData(), 25);
  const previousV11 = await doImport(app, 'replace', latestImportData(), 11);
  const ancientVersion = await doImport(app, 'replace', { apiKeys: [] }, 1);
  const missingVersionResponse = await app.request('/import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mode: 'replace', data: { apiKeys: [] } }),
  });
  const missingVersion = { status: missingVersionResponse.status, body: (await missingVersionResponse.json()) as Record<string, any> };

  assertEquals(previousV25.status, 400);
  assertEquals(previousV25.body.error, VERSION_ERROR);
  assertEquals(previousV11.status, 400);
  assertEquals(previousV11.body.error, VERSION_ERROR);
  assertEquals(ancientVersion.status, 400);
  assertEquals(ancientVersion.body.error, VERSION_ERROR);
  assertEquals(missingVersion.status, 400);
  assertEquals(missingVersion.body.error, VERSION_ERROR);
  assertEquals(await repo.apiKeys.list(), [KEY_A]);
  assertEquals((await repo.upstreams.list()).map(upstream => upstream.id), ['up_custom_a']);
});

test('import replace writes upstreams and clears replaced collections', async () => {
  const { app, repo } = setup();
  await repo.apiKeys.save(KEY_A);
  await repo.clientSettings.save('key', KEY_A.id, { openaiResponsesRetentionSeconds: 24 * 60 * 60 });
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);
  await repo.usage.set(USAGE_1);
  await repo.webSearchUsage.set(WEB_SEARCH_USAGE_1);
  await repo.openaiResponsesItems.insertMany([STORED_OPENAI_RESPONSES_ITEM], 0);
  await repo.webSearchConfig.save({
    backend: 'tavily',
    tavily: { apiKey: 'old' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });

  const result = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [KEY_B],
    upstreams: [upstreamRecordToFullJson(AZURE_UPSTREAM, AZURE_MANUAL_MODELS)],
    usage: [USAGE_2],
    searchUsage: [WEB_SEARCH_USAGE_2],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: {
      backend: 'microsoft-web-iq',
      tavily: { apiKey: '' },
      microsoftWebIq: { apiKey: 'ms-new' },
      jina: { apiKey: '' },
      passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
    },
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });

  assertEquals(result.status, 200);
  assertEquals(result.body.imported, { users: 1, externalIdentities: 0, passkeys: 0, userPreferences: 0, groups: 0, accessRecords: 0, apiKeys: 1, upstreams: 1, proxies: 0, usage: 1, searchUsage: 1, upstreamMetrics: 0, performance: 0 });
  const restoredKey = await repo.apiKeys.findByRawKey(KEY_B.key);
  if (restoredKey === null) throw new Error('restored key missing');
  assertEquals(restoredKey, KEY_B);
  const restoredUpstreams = await repo.upstreams.list();
  assertEquals(restoredUpstreams.map(({ modelsCache: _modelsCache, ...rest }) => rest), [
    (({ modelsCache: _modelsCache, ...rest }) => ({ ...rest, sortOrder: 0 }))(AZURE_UPSTREAM),
  ]);
  assertEquals(typeof restoredUpstreams[0]?.modelsCache.fetchedAt, 'number');
  assertEquals(await repo.upstreamModels.listManualModels(AZURE_UPSTREAM.id), AZURE_MANUAL_MODELS);
  assertEquals(await repo.usage.listAll(), [USAGE_2]);
  assertEquals(await repo.webSearchUsage.listAll(), [WEB_SEARCH_USAGE_2]);
  assertEquals(await repo.openaiResponsesItems.lookupMany('key-a', [STORED_OPENAI_RESPONSES_ITEM.id], 0), []);
  assertEquals(await repo.webSearchConfig.get(), {
    backend: 'microsoft-web-iq',
    tavily: { apiKey: '' },
    microsoftWebIq: { apiKey: 'ms-new' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  });
});

test('import merge upserts by repository key without clearing unrelated rows', async () => {
  const { app, repo } = setup();
  await repo.apiKeys.save(KEY_A);
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);
  await saveUpstreamForTest(repo.upstreams, AZURE_UPSTREAM, { manualModels: AZURE_MANUAL_MODELS });
  await repo.usage.set({ ...USAGE_1, requests: 10 });
  await repo.webSearchUsage.set({ ...WEB_SEARCH_USAGE_1, requests: 10 });

  const updatedCustom = { ...CUSTOM_UPSTREAM, name: 'Custom Updated', updatedAt: '2026-03-01T00:00:00.000Z' } satisfies StoredUpstreamRecord;
  const result = await doImport(app, 'merge', latestImportData({
    apiKeys: [{ ...KEY_A, name: 'Alice Updated' }, KEY_B],
    upstreams: [upstreamRecordToFullJson(updatedCustom), upstreamRecordToFullJson(COPILOT_UPSTREAM)],
    usage: [USAGE_1],
    searchUsage: [WEB_SEARCH_USAGE_1],
  }));

  assertEquals(result.status, 200);
  assertEquals((await repo.apiKeys.list()).map(key => key.name), ['Alice Updated', 'Bob']);
  assertEquals((await repo.upstreams.list()).map(upstream => [upstream.id, upstream.name, upstream.sortOrder]), [
    ['up_copilot_a', 'Remote A', 0],
    ['up_custom_a', 'Custom Updated', 1],
    ['up_azure_a', 'Local A', 2],
  ]);
  assertEquals(await repo.usage.listAll(), [USAGE_1]);
  assertEquals(await repo.webSearchUsage.listAll(), [WEB_SEARCH_USAGE_1]);
});

test('import rejects performance records that break the recorder invariants', async () => {
  const { app } = setup();

  const withPerf = (record: PerformanceMetricsRecord) => latestImportData({
    upstreamMetrics: [],
    performanceIncluded: true,
    performance: [record],
  });

  // Partition sum ≠ requests. The four disjoint counters must add up to
  // requests on any row the recorder wrote; anything else is corruption.
  const partitionMismatch = await doImport(app, 'replace', withPerf({
    ...PERFORMANCE_1,
    requests: 5,
    ttftSamplesOk: 4,
    errorsWithOutput: 0,
    errorsNoOutput: 0,
    neutral: 0,
  }));
  assertEquals(partitionMismatch.status, 400);
  expect(partitionMismatch.body.error).toContain('must equal requests');

  // tpotSamples > ttftSamplesOk + errorsWithOutput — a TPOT sample requires a
  // preceding TTFT stamp, so it can never exceed the union of healthy and
  // partial-output TTFT rows.
  const tpotBeyondTtft = await doImport(app, 'replace', withPerf({
    ...PERFORMANCE_1,
    requests: 5,
    ttftSamplesOk: 2,
    errorsWithOutput: 0,
    errorsNoOutput: 3,
    neutral: 0,
    tpotSamples: 3,
    buckets: [
      { metric: 'ttft_ms', lower: 100, upper: 142, count: 2 },
      { metric: 'tpot_us', lower: 1000, upper: 1250, count: 3 },
    ],
  }));
  assertEquals(tpotBeyondTtft.status, 400);
  expect(tpotBeyondTtft.body.error).toContain('tpotSamples must not exceed');

  // ttft_ms bucket sum does not match ttftSamplesOk + errorsWithOutput. Every
  // TTFT sample increments exactly one bucket entry, so the histogram sum has
  // to equal the counter sum or percentile queries lie.
  const ttftBucketMismatch = await doImport(app, 'replace', withPerf({
    ...PERFORMANCE_1,
    requests: 5,
    ttftSamplesOk: 4,
    errorsWithOutput: 0,
    errorsNoOutput: 1,
    neutral: 0,
    tpotSamples: 4,
    buckets: [
      { metric: 'ttft_ms', lower: 100, upper: 142, count: 3 },
      { metric: 'tpot_us', lower: 1000, upper: 1250, count: 4 },
    ],
  }));
  assertEquals(ttftBucketMismatch.status, 400);
  expect(ttftBucketMismatch.body.error).toContain('ttft_ms bucket sum');

  // tpot_us bucket sum does not match tpotSamples
  const tpotBucketMismatch = await doImport(app, 'replace', withPerf({
    ...PERFORMANCE_1,
    tpotSamples: 4,
    buckets: [
      { metric: 'ttft_ms', lower: 100, upper: 142, count: 4 },
      { metric: 'tpot_us', lower: 1000, upper: 1250, count: 2 },
    ],
  }));
  assertEquals(tpotBucketMismatch.status, 400);
  expect(tpotBucketMismatch.body.error).toContain('tpot_us bucket sum');

  // Duplicate {metric, lower, upper} tuples would silently over-count in
  // the aggregator's per-bucket merge.
  const duplicateBucket = await doImport(app, 'replace', withPerf({
    ...PERFORMANCE_1,
    ttftSamplesOk: 4,
    errorsWithOutput: 0,
    errorsNoOutput: 1,
    neutral: 0,
    requests: 5,
    tpotSamples: 4,
    buckets: [
      { metric: 'ttft_ms', lower: 100, upper: 142, count: 2 },
      { metric: 'ttft_ms', lower: 100, upper: 142, count: 2 },
      { metric: 'tpot_us', lower: 1000, upper: 1250, count: 4 },
    ],
  }));
  assertEquals(duplicateBucket.status, 400);
  expect(duplicateBucket.body.error).toContain('duplicate bucket');
});

test('import rejects invalid records before clearing existing data', async () => {
  const { app, repo } = setup();
  await repo.apiKeys.save(KEY_A);
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);
  await repo.webSearchUsage.set(WEB_SEARCH_USAGE_1);

  const badApiKeys = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [{ ...KEY_B, key: '' }],
    upstreams: [],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });
  const badUsage = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [],
    upstreams: [],
    usage: [{ ...USAGE_2, requests: -1 }],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });
  const badUpstream = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [],
    upstreams: [{ ...upstreamRecordToFullJson(CUSTOM_UPSTREAM), config: { baseUrl: '', apiKey: 'sk' } }],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });
  const invalidKind = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [],
    upstreams: [{ ...upstreamRecordToFullJson(CUSTOM_UPSTREAM), kind: 'Invalid_Kind!' }],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });
  const badOptions = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [],
    upstreams: [{ ...upstreamRecordToFullJson(CUSTOM_UPSTREAM), option_overrides: { madeUpOption: true } }],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });
  const legacyFlags = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [],
    upstreams: [{ ...upstreamRecordToFullJson(CUSTOM_UPSTREAM), flag_overrides: { 'vendor-qwen': true } }],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });
  const badWebSearchUsage = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [SEED_ADMIN],
    apiKeys: [],
    upstreams: [],
    usage: [],
    searchUsage: [{ backend: 'not-real', keyId: 'key-a', hour: '2026-01-01T10', requests: 1 }],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  });

  assertEquals(badApiKeys.status, 400);
  expect(badApiKeys.body.error).toContain('apiKeys');
  assertEquals(badUsage.status, 400);
  expect(badUsage.body.error).toContain('usage');
  assertEquals(badUpstream.status, 400);
  expect(badUpstream.body.error).toContain('upstreams');
  assertEquals(invalidKind.status, 400);
  assertEquals(badOptions.status, 400);
  expect(badOptions.body.error).toContain('option_overrides');
  assertEquals(legacyFlags.status, 400);
  expect(legacyFlags.body.error).toContain('flag_overrides');
  assertEquals(badWebSearchUsage.status, 400);
  expect(badWebSearchUsage.body.error).toContain('searchUsage');
  assertEquals(await repo.apiKeys.list(), [KEY_A]);
  assertEquals(await repo.upstreams.list(), [CUSTOM_UPSTREAM]);
  assertEquals(await repo.webSearchUsage.listAll(), [WEB_SEARCH_USAGE_1]);
});

test('import strips unknown fields at transferable record boundaries', async () => {
  const { app, repo } = setup();
  const result = await doImport(app, 'replace', latestImportData({
    ...EMPTY_ACCESS_TRANSFER,
    users: [{ ...SEED_ADMIN, smuggled: true }],
    apiKeys: [{ ...KEY_A, smuggled: true }],
    upstreams: [{ ...upstreamRecordToFullJson(CUSTOM_UPSTREAM), smuggled: true }],
    proxies: [{ id: 'p1', name: 'Proxy', url: HTTP_PROXY_URL, dial_timeout_seconds: null, smuggled: true }],
    usage: [{
      ...USAGE_1,
      smuggled: true,
      metrics: USAGE_1.metrics.map(metric => ({ ...metric, smuggled: true })),
    }],
    searchUsage: [{ ...WEB_SEARCH_USAGE_1, smuggled: true }],
    upstreamMetrics: [],
    performanceIncluded: true,
    performance: [{
      ...PERFORMANCE_1,
      smuggled: true,
      buckets: PERFORMANCE_1.buckets.map(bucket => ({ ...bucket, smuggled: true })),
    }],
  }));

  assertEquals(result.status, 200);
  for (const record of [
    ...(await repo.users.listIncludingDeleted()),
    ...(await repo.apiKeys.listIncludingDeleted()),
    ...(await repo.upstreams.list()),
    ...(await repo.proxies.list()),
    ...(await repo.usage.listAll()),
    ...(await repo.webSearchUsage.listAll()),
    ...(await repo.performance.listAll()),
  ]) {
    assertEquals('smuggled' in record, false);
  }
  assertEquals((await repo.usage.listAll())[0].metrics.some(metric => 'smuggled' in metric), false);
  assertEquals((await repo.performance.listAll())[0].buckets.some(bucket => 'smuggled' in bucket), false);
});

test('import rejects api key unique identity conflicts before mutating', async () => {
  const { app, repo } = setup();
  await repo.apiKeys.save(KEY_A);
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);

  const duplicateRawKey = await doImport(app, 'replace', latestImportData({
    apiKeys: [KEY_B, { ...KEY_A, id: 'key-c', key: KEY_B.key }],
  }));
  const duplicateId = await doImport(app, 'replace', latestImportData({
    apiKeys: [KEY_B, { ...KEY_B, name: 'Duplicate Bob' }],
  }));
  const duplicateServerSecret = await doImport(app, 'replace', latestImportData({
    apiKeys: [KEY_B, { ...KEY_A, id: 'key-c', key: 'secret-c', serverSecret: KEY_B.serverSecret }],
  }));
  const mergeExistingRawKeyConflict = await doImport(app, 'merge', latestImportData({
    apiKeys: [{ ...KEY_B, key: KEY_A.key }],
  }));
  const mergeExistingServerSecretConflict = await doImport(app, 'merge', latestImportData({
    apiKeys: [{ ...KEY_B, serverSecret: KEY_A.serverSecret }],
  }));

  assertEquals(duplicateRawKey.status, 400);
  expect(duplicateRawKey.body.error).toContain('raw key');
  assertEquals(duplicateId.status, 400);
  expect(duplicateId.body.error).toContain('id key-b');
  assertEquals(duplicateServerSecret.status, 400);
  expect(duplicateServerSecret.body.error).toContain('server secret');
  assertEquals(mergeExistingRawKeyConflict.status, 400);
  expect(mergeExistingRawKeyConflict.body.error).toContain('raw key');
  assertEquals(mergeExistingServerSecretConflict.status, 400);
  expect(mergeExistingServerSecretConflict.body.error).toContain('server secret');
  assertEquals(await repo.apiKeys.list(), [KEY_A]);
  assertEquals(await repo.upstreams.list(), [CUSTOM_UPSTREAM]);
});

const HTTP_PROXY_URL = 'http://198.51.100.20:3128';
const SOCKS_PROXY_URL = 'socks5://user:pass@198.51.100.10:1080';

test('import in replace mode rejects an upstream fallback reference that does not resolve to an imported proxy', async () => {
  const { app, repo } = setup();
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);

  const result = await doImport(app, 'replace', latestImportData({
    upstreams: [{ ...upstreamRecordToFullJson(CUSTOM_UPSTREAM), proxy_fallback_list: [{ id: 'p_missing' }, { id: 'direct_fetch' }] }],
    proxies: [],
  }));

  assertEquals(result.status, 400);
  expect(result.body.error).toContain('p_missing');
  assertEquals(await repo.upstreams.list(), [CUSTOM_UPSTREAM]);
});

test('import replace wipes proxy_upstream_backoffs alongside the proxies it cools down', async () => {
  // Backoff rows survive only as long as the proxy_id they reference is real;
  // a replace import that brings in a fresh proxy with the same id as a wiped
  // one would otherwise have its first dials short-circuited by a stale
  // cool-down row from the prior catalog.
  const { app, repo } = setup();
  await repo.proxies.save({ id: 'p_old', name: 'Old', url: HTTP_PROXY_URL, dialTimeoutSeconds: null });
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);
  await repo.proxyBackoffs.recordDialFailure('p_old', CUSTOM_UPSTREAM.id, 'transport reset', TEST_PROXY_DIAL_BACKOFF_POLICY);
  assertEquals((await repo.proxyBackoffs.listAll()).length, 1);

  const result = await doImport(app, 'replace', latestImportData({
    proxies: [{ id: 'p_old', name: 'New', url: SOCKS_PROXY_URL, dial_timeout_seconds: null }],
    upstreams: [upstreamRecordToFullJson(CUSTOM_UPSTREAM)],
  }));

  assertEquals(result.status, 200);
  assertEquals(await repo.proxyBackoffs.listAll(), []);
});

test('replace import refuses payload missing user 1', async () => {
  const { app } = setup();
  const result = await doImport(app, 'replace', {
    ...EMPTY_ACCESS_TRANSFER,
    users: [USER_BOB],
    apiKeys: [],
    upstreams: [],
    usage: [],
    searchUsage: [],
    upstreamMetrics: [],
    performanceIncluded: false,
    searchConfig: DEFAULT_WEB_SEARCH_CONFIG,
    siteSettings: { siteName: null, publicOrigin: null, offloadLargeRequestFields: null },
    singleSignOn: SINGLE_SIGN_ON_OFF,
  }, EXPORT_VERSION);
  assertEquals(result.status, 400);
  expect(result.body.error).toContain('user 1');
});

test('a full export re-imports verbatim — the export→import round trip is closed', async () => {
  const { app, repo } = setup();
  const boundUser = { ...BOUND_BOB, id: 3, username: 'dave', email: 'dave@example.com' };
  const boundIdentity = { ...BOB_IDENTITY, userId: boundUser.id };
  const bobPasskey = {
    id: 'cred-bob-1',
    userId: USER_BOB.id,
    name: 'Bob Key',
    publicKey: 'cHVibGljLWtleQ',
    counter: 2,
    deviceType: 'multiDevice' as const,
    backedUp: true,
    transports: ['internal'],
    aaguid: '00000000-0000-0000-0000-000000000000',
    createdAt: '2026-12-29T00:00:00.000Z',
    lastUsedAt: null,
  };
  await repo.restoreUsers({ mode: 'merge', users: [SEED_ADMIN, USER_BOB, boundUser], externalIdentities: [boundIdentity], passkeys: [bobPasskey] });
  await repo.apiKeys.save(KEY_A);
  await repo.apiKeys.save({ ...KEY_B, userId: USER_BOB.id, enabled: false });
  const quota = {
    id: crypto.randomUUID(), userId: USER_BOB.id, upstreamId: 'up_copilot_a', limitUsd: '2', hardLimitUsd: '3', enforce: true,
    reset: { kind: 'upstream' as const, upstreamId: 'up_copilot_a', metric: { name: 'quota.window.used_percent', labels: { window_seconds: 18_000 } } },
    observedCycleStart: 900, startsAt: 1_000, spentUsd: '2.75', unpriced: true,
  };
  const settlement = {
    id: crypto.randomUUID(), keyId: KEY_B.id, upstream: 'up_copilot_a', timestamp: 1_100, spentUsd: '0.25', unpriced: false,
  };
  assertEquals(await repo.userQuotas.insert(quota), true);
  await repo.usage.setSettlement(settlement);
  await saveUpstreamForTest(repo.upstreams, COPILOT_UPSTREAM);
  await saveUpstreamForTest(repo.upstreams, CUSTOM_UPSTREAM);
  await saveUpstreamForTest(repo.upstreams, AZURE_UPSTREAM, { manualModels: AZURE_MANUAL_MODELS });
  await repo.usage.set(USAGE_1);
  await repo.usage.set(USAGE_2);
  await repo.webSearchUsage.set(WEB_SEARCH_USAGE_1);
  await repo.webSearchUsage.set(WEB_SEARCH_USAGE_2);
  await repo.performance.set(PERFORMANCE_1);
  await repo.performance.set(PERFORMANCE_2);
  const config = {
    backend: 'tavily' as const,
    tavily: { apiKey: 'tk' },
    microsoftWebIq: { apiKey: '' },
    jina: { apiKey: '' },
    passthroughOpenAiSearch: { enabled: false, upstreamId: '', model: '' },
  };
  await repo.webSearchConfig.save(config);
  await repo.siteSettings.save({ siteName: 'Acme Gateway', publicOrigin: 'https://acme.example.com', offloadLargeRequestFields: true });
  await repo.clientSettings.save('global', 'global', {
    earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
    streamItemSerialization: 'always',
  });
  await repo.clientSettings.save('user', String(USER_BOB.id), {
    earlyStreamResponse: { mode: 'all', value: false },
  });
  await repo.clientSettings.save('key', KEY_A.id, {
    earlyStreamResponse: { mode: 'all', value: true },
  });

  const exported = await doExport(app, true);
  assertEquals(exported.version, EXPORT_VERSION);
  assertEquals(exported.data.userQuotas, [quota]);
  assertEquals(exported.data.usageSettlements, [settlement]);

  // Replace-import the export's own `data`, verbatim. If the export emits any
  // shape the import parser rejects, this 400s — the round trip is the
  // invariant, so this test fails the moment the two sides drift.
  const result = await doImport(app, 'replace', exported.data, EXPORT_VERSION);
  assertEquals(result.status, 200);
  assertEquals(result.body.imported, { users: 3, externalIdentities: 1, passkeys: 1, userPreferences: 0, groups: 0, accessRecords: 0, apiKeys: 2, upstreams: 3, proxies: 0, usage: 2, searchUsage: 2, upstreamMetrics: 0, performance: 2 });

  // Spot-check fidelity across collection types (order-independent).
  const restoredQuota = await repo.userQuotas.get(quota.id);
  if (restoredQuota === null) throw new Error('restored quota missing');
  const { revision: _revision, ...quotaValue } = restoredQuota;
  assertEquals(quotaValue, quota);
  assertEquals(await repo.usage.listSettlements(), [settlement]);
  assertEquals((await repo.upstreams.list()).find(u => u.id === 'up_copilot_a')?.state, COPILOT_UPSTREAM.state);
  assertEquals((await repo.users.listIncludingDeleted()).find(u => u.id === USER_BOB.id), USER_BOB);
  assertEquals((await repo.users.listIncludingDeleted()).find(u => u.id === boundUser.id), boundUser);
  assertEquals(await repo.externalIdentities.listAll(), [boundIdentity]);
  assertEquals(await repo.passkeys.listAll(), [bobPasskey]);
  const restoredKeyB = await repo.apiKeys.findByRawKey(KEY_B.key);
  assertEquals(restoredKeyB?.userId, USER_BOB.id);
  assertEquals(restoredKeyB?.enabled, false);
  const restoredKeyA = await repo.apiKeys.findByRawKey(KEY_A.key);
  if (restoredKeyA === null) throw new Error('restored key A missing');
  assertEquals((await repo.usage.listAll()).find(u => u.keyId === restoredKeyA.id && u.hour === USAGE_1.hour), { ...USAGE_1, keyId: restoredKeyA.id });
  assertEquals((await repo.performance.listAll()).find(p => p.keyId === restoredKeyA.id && p.hour === PERFORMANCE_1.hour), { ...PERFORMANCE_1, keyId: restoredKeyA.id });
  assertEquals(await repo.webSearchConfig.get(), config);
  assertEquals(await repo.siteSettings.get(), { siteName: 'Acme Gateway', publicOrigin: 'https://acme.example.com', offloadLargeRequestFields: true });
  assertEquals(await repo.clientSettings.getEffectiveLayers(USER_BOB.id, KEY_A.id), {
    global: {
      earlyStreamResponse: { mode: 'per-protocol', protocols: { openaiResponses: true } },
      streamItemSerialization: 'always',
    },
    user: { earlyStreamResponse: { mode: 'all', value: false } },
    key: { earlyStreamResponse: { mode: 'all', value: true } },
  });
});

test('import rejects unknown user/key references and duplicates in clientSettings', async () => {
  const { app } = setup();
  const badUser = await doImport(app, 'replace', latestImportData({
    clientSettings: [{ scope: 'user', scopeId: '999', settings: { earlyStreamResponse: { mode: 'all', value: true } } }],
  }));
  assertEquals(badUser.status, 400);

  const badKey = await doImport(app, 'replace', latestImportData({
    clientSettings: [{ scope: 'key', scopeId: 'missing-key', settings: { earlyStreamResponse: { mode: 'all', value: true } } }],
  }));
  assertEquals(badKey.status, 400);

  const duplicate = await doImport(app, 'replace', latestImportData({
    clientSettings: [
      { scope: 'global', scopeId: 'global', settings: { earlyStreamResponse: { mode: 'all', value: true } } },
      { scope: 'global', scopeId: 'global', settings: { earlyStreamResponse: { mode: 'all', value: false } } },
    ],
  }));
  assertEquals(duplicate.status, 400);
});

test('replace-mode import cuts SSE subscribers for every pre-existing dump key', async () => {
  const { app, repo } = setup();
  await repo.apiKeys.save({ ...KEY_A, dumpRetentionSeconds: 3600 });
  await repo.apiKeys.save({ ...KEY_B, dumpRetentionSeconds: 1800 });
  const stubs = installDumpStubs(initDumpStore, initDumpBroker);

  const result = await doImport(app, 'replace', latestImportData({
    apiKeys: [{ ...KEY_A, dumpRetentionSeconds: 3600 }],
  }));
  assertEquals(result.status, 200);
  assertEquals(stubs.closedChannels.some(c => c.keyId === KEY_A.id), true);
  assertEquals(stubs.closedChannels.some(c => c.keyId === KEY_B.id), true);
});

test('backup restores historical upstream gauges and replaces existing metrics', async () => {
  const { app, repo } = setup();
  await repo.users.save(SEED_ADMIN);
  const labels = JSON.parse('{"window_seconds":18000,"__proto__":"prototype","limit":"codex"}') as Record<string, string | number>;
  const record = { upstreamId: 'deleted-seat', name: 'quota.window.used_percent', labels, timestamp: 1_000, value: 25 };
  await repo.upstreamMetrics.set(record);
  const backup = await doExport(app);
  assertEquals(Object.keys(backup.data.upstreamMetrics[0]!.labels), ['__proto__', 'limit', 'window_seconds']);
  assertEquals(Object.hasOwn(backup.data.upstreamMetrics[0]!.labels, '__proto__'), true);
  await repo.upstreamMetrics.set({ ...record, timestamp: 70_000, value: 80 });
  const restored = await doImport(app, 'replace', backup.data, backup.version);
  assertEquals(restored.status, 200);
  assertEquals(restored.body.imported.upstreamMetrics, 1);
  const [restoredRecord] = await repo.upstreamMetrics.listAll();
  assertEquals(restoredRecord, record);
  assertEquals(Object.hasOwn(restoredRecord!.labels, '__proto__'), true);
});

test('export and import round-trip unregistered plugin upstreams losslessly with raw config, state, and manual_models', async () => {
  const { app, repo } = setup();
  await repo.users.save(SEED_ADMIN);
  const pluginManualModels = [
    { upstreamModelId: 'acme-chat', kind: 'generation' as const, endpoints: { openaiChatCompletions: {} } },
  ];
  await repo.upstreams.insert({
    upstream: {
      id: 'up_plugin_offline',
      kind: 'acme-offline',
      name: 'Acme Offline',
      enabled: true,
      usageRefreshIntervalMinutes: 0,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      optionOverrides: {},
      disabledPublicModelIds: ['hidden-1'],
      proxyFallbackList: [],
      modelPrefix: null,
      hue: 120,
      config: { baseUrl: 'https://acme.example.com', apiKey: 'sk-acme-raw' },
      state: { refreshToken: 'rt-raw-secret', expiresAt: 1_900_000_000 },
    },
    manualModels: pluginManualModels,
  });

  const backup = await doExport(app);
  const exportedUpstream = backup.data.upstreams[0] as Record<string, unknown>;
  assertEquals(exportedUpstream.kind, 'acme-offline');
  assertEquals('pluginUnavailable' in exportedUpstream, false);
  assertEquals(exportedUpstream.config, { baseUrl: 'https://acme.example.com', apiKey: 'sk-acme-raw' });
  assertEquals(exportedUpstream.state, { refreshToken: 'rt-raw-secret', expiresAt: 1_900_000_000 });
  assertEquals(exportedUpstream.manual_models, pluginManualModels);

  const restored = await doImport(app, 'replace', backup.data, backup.version);
  assertEquals(restored.status, 200);
  assertEquals(restored.body.imported.upstreams, 1);

  const stored = await repo.upstreams.getById('up_plugin_offline');
  assertEquals(stored?.kind, 'acme-offline');
  assertEquals(stored?.config, { baseUrl: 'https://acme.example.com', apiKey: 'sk-acme-raw' });
  assertEquals(stored?.state, { refreshToken: 'rt-raw-secret', expiresAt: 1_900_000_000 });
  assertEquals(await repo.upstreamModels.listManualModels('up_plugin_offline'), pluginManualModels);
});
