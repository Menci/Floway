import { test } from 'vitest';

import { CREDIT_BALANCE, USAGE_TOTALS } from './usage-fixture.ts';
import { OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS, fetchOllamaAccount, refreshOllamaAccount } from '../src/account-probe.ts';
import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaUpstreamPlugin } from '../src/index.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import { asEntry } from '@floway-dev/pipeline';
import {
  assertEquals,
  assertExists,
  collectManagedStream,
  createTestHostScope,
  stubUpstreamModel,
  stubUpstreamServices,
  withMockedFetch,
} from '@floway-dev/test-utils';
import {
  directFetcher,
  toUpstreamSnapshot,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const UPSTREAM_ID = 'up_ollama_account';

const cloudRecord = (overrides: Partial<UpstreamRecord> = {}): UpstreamRecord => ({
  id: UPSTREAM_ID,
  kind: 'ollama',
  name: 'Ollama Cloud',
  enabled: true,
  usageRefreshIntervalMinutes: 0,
  sortOrder: 0,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true },
  state: null,
  flagOverrides: {},
  disabledPublicModelIds: [],
  proxyFallbackList: [],
  modelPrefix: null,
  hue: 210,
  ...overrides,
});

// Verbatim from a live ollama.com account. The keys are capitalized and the
// body carries fields the client's own `UserResponse` never declares, so a
// reader keyed on that type's json tags — `plan`, `name`, `email` — finds
// nothing here.
const ME_BODY = {
  ID: '7787cb5e-5f5b-413f-9d59-1faf845206b4',
  CreatedAt: '2026-06-19T06:58:23.160933Z',
  Email: 'operator@example.com',
  Name: 'operator',
  Bio: '',
  AvatarURL: '/public/assets/00000000-0000-1000-8000-000000000000.png',
  FirstName: '',
  LastName: '',
  Links: [],
  Plan: 'free',
};

const createStateRepo = (initialState: unknown = null) => {
  let current = initialState;
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...cloudRecord(), state: current, version: 1 }),
      saveState: async (_id, mutate) => {
        current = mutate(current, 1);
      },
    },
  };
  return { repo, read: () => readOllamaUpstreamState(current) };
};

test('the account probe reads the plan and identity ollama.com actually sends', async () => {
  const { config } = assertOllamaUpstreamRecord(cloudRecord());
  await withMockedFetch(
    request => {
      assertEquals(request.url, 'https://ollama.com/api/me');
      assertEquals(request.method, 'POST');
      assertEquals(request.headers.get('authorization'), 'Bearer ollama_test');
      return new Response(JSON.stringify(ME_BODY), { status: 200 });
    },
    async () => {
      const account = await fetchOllamaAccount(config, directFetcher);
      assertEquals(account.plan, 'free');
      assertEquals(account.name, 'operator');
      assertEquals(account.email, 'operator@example.com');
    },
  );
});

test('the account slot resolves a race by read time', async () => {
  const { config } = assertOllamaUpstreamRecord(cloudRecord());
  const stateRepo = createStateRepo();
  await withMockedFetch(
    () => new Response(JSON.stringify(ME_BODY), { status: 200 }),
    () => refreshOllamaAccount(UPSTREAM_ID, config, directFetcher, stateRepo.repo),
  );
  const written = stateRepo.read().account;
  assertEquals(written?.plan, 'free');

  // A reading that predates the stored one does not roll the slot back.
  const repoWithNewer = createStateRepo({ account: { ...written, fetchedAt: Date.now() + 60_000, plan: 'pro' } });
  await withMockedFetch(
    () => new Response(JSON.stringify(ME_BODY), { status: 200 }),
    () => refreshOllamaAccount(UPSTREAM_ID, config, directFetcher, repoWithNewer.repo),
  );
  assertEquals(repoWithNewer.read().account?.plan, 'pro');
});

// Drives the pipeline so the arming decision is exercised where it is made.
const callChat = async (
  record: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  onCall: (pathname: string) => void,
  purposes: Array<'data-plane' | 'auxiliary' | undefined>,
): Promise<void> => {
  const pipeline = ollamaUpstreamPlugin.pipelines.openaiChatCompletions;
  assertExists(pipeline);
  const space = upstreamOperationFacts<'openaiChatCompletions'>();
  const dispatch = space.defineStage({
    name: 'test-mount:openaiChatCompletions',
    request: { needs: upstreamEntrySlots<'openaiChatCompletions'>() },
    into: { upstream: { response: { needs: upstreamExitSlots<'openaiChatCompletions'>() } } },
    execute: async (facts, scope) => await scope.into.upstream(facts),
  });
  const entry = asEntry(space.compose('test-entry:openaiChatCompletions', {
    entry: upstreamEntrySlots<'openaiChatCompletions'>(),
    exit: upstreamExitSlots<'openaiChatCompletions'>(),
    stages: [],
    ending: dispatch,
    targets: { upstream: pipeline },
  }));
  const { host, settle, errors } = createTestHostScope();
  await withMockedFetch(
    request => {
      const { pathname } = new URL(request.url);
      onCall(pathname);
      if (pathname === '/api/me') return new Response(JSON.stringify(ME_BODY), { status: 200 });
      if (pathname === '/api/usage') return Response.json(USAGE_TOTALS);
      if (pathname === '/api/balance') return Response.json(CREDIT_BALANCE);
      return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    },
    async () => {
      const call = host.run(entry, {
        'http.headers': [],
        upstream: toUpstreamSnapshot(record),
        model: stubUpstreamModel({ id: 'gpt-oss:120b', upstreamModelId: 'gpt-oss:120b', upstreamData: 'gpt-oss:120b' }),
        payload: { model: 'gpt-oss:120b', messages: [] },
      }, {
        services: stubUpstreamServices({
          repo,
          fetcher: async (_upstream, options) => {
            purposes.push(options?.purpose);
            return directFetcher;
          },
        }),
      });
      const result = await call;
      if (result.outcome.kind === 'stream') {
        await collectManagedStream(host, result.outcome.stream);
      }
      host.abort(call).discard();
      host.close();
      await settle();
    },
  );
  assertEquals(errors, []);
};

test('an inference call arms the account probe on its own daily interval using auxiliary fetcher', async () => {
  let probes = 0;
  const purposes: Array<'data-plane' | 'auxiliary' | undefined> = [];
  const count = (pathname: string) => { if (pathname === '/api/me') probes++; };

  await callChat(cloudRecord(), createStateRepo().repo, count, purposes);
  assertEquals(probes, 1);
  assertEquals(purposes, [undefined, 'auxiliary']);

  // Fresh enough for the account, stale for the usage window beside it: the
  // longer interval is what keeps this one from riding along.
  const hourOld = { account: { fetchedAt: Date.now() - 60 * 60 * 1000, plan: 'free', name: null, email: null } };
  await callChat(cloudRecord(), createStateRepo(hourOld).repo, count, purposes);
  assertEquals(probes, 1);

  const dayOld = { account: { fetchedAt: Date.now() - OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS, plan: 'free', name: null, email: null } };
  await callChat(cloudRecord(), createStateRepo(dayOld).repo, count, purposes);
  assertEquals(probes, 2);
});
