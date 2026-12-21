import { afterEach, describe, expect, test, vi } from 'vitest';

import {
  OLLAMA_ACCOUNT_FAILURE_COOLDOWN_MS,
  OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS,
  fetchOllamaAccount,
  refreshOllamaAccount,
} from '../src/account-probe.ts';
import { assertOllamaUpstreamRecord } from '../src/config.ts';
import { ollamaPipelines } from '../src/pipelines/index.ts';
import { readOllamaUpstreamState } from '../src/state.ts';
import { CREDIT_BALANCE, USAGE_TOTALS } from './usage-fixture.ts';
import { directFetcher, type Fetcher } from '@floway-dev/http';
import { runPipeline, withMockedFetch } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamRecord, type UpstreamRuntimeRepo } from '@floway-dev/upstream';
import { stubUpstreamModel, stubUpstreamServices } from '@floway-dev/upstream/testing';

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
  optionOverrides: {},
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

const withStateRepo = (state: unknown = null, version = 1, id = UPSTREAM_ID) => {
  let current = state;
  let currentVersion = version;
  const repo: UpstreamRuntimeRepo = {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...cloudRecord({ id }), state: current, version: currentVersion }),
      saveState: async (_id, mutate) => {
        current = mutate(current, currentVersion);
      },
    },
  };
  return {
    repo,
    read: () => readOllamaUpstreamState(current),
    bumpVersion: (next: number) => { currentVersion = next; },
  };
};

const callChat = async (
  record: UpstreamRecord,
  repo: UpstreamRuntimeRepo,
  onCall: (pathname: string) => void,
  options: {
    readonly version?: number;
    readonly meStatus?: number;
  } = {},
): Promise<void> => {
  const fetcher: Fetcher = async url => {
    const { pathname } = new URL(url);
    onCall(pathname);
    if (pathname === '/api/me') {
      return options.meStatus !== undefined && options.meStatus !== 200
        ? new Response('service unavailable', { status: options.meStatus })
        : new Response(JSON.stringify(ME_BODY), { status: 200 });
    }
    if (pathname === '/api/usage') return Response.json(USAGE_TOTALS);
    if (pathname === '/api/balance') return Response.json(CREDIT_BALANCE);
    return new Response('data: [DONE]\n\n', { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const result = await runPipeline(
    ollamaPipelines.openaiChatCompletions,
    {
      upstream: toUpstreamSnapshot({ ...record, version: options.version ?? 1 }),
      model: stubUpstreamModel({ upstreamModelId: 'gpt-oss:120b' }),
      payload: { messages: [] },
    },
    stubUpstreamServices({ http: { fetcher: () => fetcher }, repo }),
    {
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const _item of host.open(res.response.value.body)) { /* drain */ }
        }
      },
    },
  );
  expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
};

afterEach(() => {
  vi.useRealTimers();
});

describe('Ollama account probe', () => {
  test('reads the plan and identity ollama.com actually sends', async () => {
    const { config } = assertOllamaUpstreamRecord(cloudRecord());
    await withMockedFetch(
      request => {
        expect(request.url).toBe('https://ollama.com/api/me');
        expect(request.method).toBe('POST');
        expect(request.headers.get('authorization')).toBe('Bearer ollama_test');
        return new Response(JSON.stringify(ME_BODY), { status: 200 });
      },
      async () => {
        const account = await fetchOllamaAccount(config, directFetcher);
        expect(account.plan).toBe('free');
        expect(account.name).toBe('operator');
        expect(account.email).toBe('operator@example.com');
      },
    );
  });

  test('resolves a race by read time and fences writes on upstream version', async () => {
    const { config } = assertOllamaUpstreamRecord(cloudRecord());
    const stateRepo = withStateRepo();
    await withMockedFetch(
      () => new Response(JSON.stringify(ME_BODY), { status: 200 }),
      () => refreshOllamaAccount(UPSTREAM_ID, config, directFetcher, stateRepo.repo),
    );
    const written = stateRepo.read().account;
    expect(written?.plan).toBe('free');

    const repoWithNewer = withStateRepo({ account: { ...written, fetchedAt: Date.now() + 60_000, plan: 'pro' } });
    await withMockedFetch(
      () => new Response(JSON.stringify(ME_BODY), { status: 200 }),
      () => refreshOllamaAccount(UPSTREAM_ID, config, directFetcher, repoWithNewer.repo),
    );
    expect(repoWithNewer.read().account?.plan).toBe('pro');

    const reconfiguredRepo = withStateRepo(null, 1);
    const fetcher: Fetcher = async () => {
      reconfiguredRepo.bumpVersion(2);
      return new Response(JSON.stringify(ME_BODY), { status: 200 });
    };
    await refreshOllamaAccount(UPSTREAM_ID, config, fetcher, reconfiguredRepo.repo, 1);
    expect(reconfiguredRepo.read().account).toBeNull();
  });

  test('an inference call arms the account probe on its own daily interval via detach', async () => {
    let probes = 0;
    const count = (pathname: string) => {
      if (pathname === '/api/me') probes++;
    };

    await callChat(cloudRecord(), withStateRepo(null).repo, count);
    expect(probes).toBe(1);

    // Fresh enough for the account, stale for the usage window beside it: the
    // longer interval keeps this one from riding along.
    const hourOld = { account: { fetchedAt: Date.now() - 60 * 60 * 1000, plan: 'free', name: null, email: null } };
    await callChat(cloudRecord(), withStateRepo(hourOld).repo, count);
    expect(probes).toBe(1);

    const dayOld = { account: { fetchedAt: Date.now() - OLLAMA_ACCOUNT_PROBE_MIN_INTERVAL_MS, plan: 'free', name: null, email: null } };
    await callChat(cloudRecord(), withStateRepo(dayOld).repo, count);
    expect(probes).toBe(2);
  });

  test('persistent /api/me failures back off in memory per (id, version) without mutating persisted account schema', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(1_000_000);
    const backoffId = 'up_ollama_account_backoff';
    const record = cloudRecord({ id: backoffId });
    const stateRepo = withStateRepo(null, 1, backoffId);
    let meCalls = 0;
    const count = (pathname: string) => {
      if (pathname === '/api/me') meCalls++;
    };

    // Initial failure arms the 60s in-memory failure cooldown and leaves state.account null.
    await callChat(record, stateRepo.repo, count, { version: 1, meStatus: 503 });
    expect(meCalls).toBe(1);
    expect(stateRepo.read().account).toBeNull();

    // Subsequent call within cooldown skips /api/me.
    vi.setSystemTime(1_000_000 + OLLAMA_ACCOUNT_FAILURE_COOLDOWN_MS - 1);
    await callChat(record, stateRepo.repo, count, { version: 1, meStatus: 503 });
    expect(meCalls).toBe(1);

    // After the cooldown elapses, /api/me is retried.
    vi.setSystemTime(1_000_000 + OLLAMA_ACCOUNT_FAILURE_COOLDOWN_MS);
    await callChat(record, stateRepo.repo, count, { version: 1, meStatus: 503 });
    expect(meCalls).toBe(2);

    // Reconfiguring the upstream (bumping version) bypasses the previous version's cooldown immediately.
    stateRepo.bumpVersion(2);
    await callChat(record, stateRepo.repo, count, { version: 2, meStatus: 200 });
    expect(meCalls).toBe(3);
    expect(stateRepo.read().account?.plan).toBe('free');
  });
});
