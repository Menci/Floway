import { afterEach, beforeEach, expect, test, vi } from 'vitest';

import { runUpstreamScheduledTasks } from '../src/upstreams.ts';
import { initRepo, SqlRepo } from '@floway-dev/gateway-repo';
import { createSqliteTestDb } from '@floway-dev/gateway-repo/testing';
import { buildMockUpstreamRecord } from '@floway-dev/gateway-runtime/testing';
import { initSocketDial } from '@floway-dev/platform';
import { resetSocketDialForTesting } from '@floway-dev/platform/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';
import { createMockUpstreamRegistration, withMockUpstreamRegistrations } from '@floway-dev/upstream/testing';

let repo: SqlRepo;

beforeEach(async () => {
  repo = new SqlRepo(await createSqliteTestDb());
  initRepo(repo);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetSocketDialForTesting();
});

test('dispatches scheduled tasks for enabled upstreams with an interval and passes working fetcher and repo', async () => {
  const seen: string[] = [];
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({
      id: 'up_sched_a',
      kind: 'copilot',
      usageRefreshIntervalMinutes: 5,
      config: { baseUrl: 'https://sched-a.example.com', apiKey: 'sk-a' },
    }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({
      id: 'up_sched_b',
      kind: 'chatgpt',
      usageRefreshIntervalMinutes: 15,
      config: { baseUrl: 'https://sched-b.example.com', apiKey: 'sk-b' },
    }),
  });

  const makeRegistration = (kind: 'copilot' | 'chatgpt') =>
    createMockUpstreamRegistration({
      kind,
      runScheduledTask: async (record, { fetcher, repo: runtimeRepo }) => {
        seen.push(record.id);
        const cfg = record.config as { baseUrl: string };
        const doFetch = await fetcher(record);
        const res = await doFetch(`${cfg.baseUrl}/probe`, { method: 'GET', headers: {} });
        const payload = await res.json() as { quota: number };
        await runtimeRepo.upstreams.saveState(record.id, () => ({ quota: payload.quota }));
      },
    });

  await withMockUpstreamRegistrations([makeRegistration('copilot'), makeRegistration('chatgpt')], async () => {
    await withMockedFetch(request => {
      const hostname = new URL(request.url).hostname;
      return jsonResponse({ quota: hostname === 'sched-a.example.com' ? 42 : 99 });
    }, async () => {
      await runUpstreamScheduledTasks('TEST');
    });
  });

  expect(seen.toSorted()).toEqual(['up_sched_a', 'up_sched_b']);
  expect((await repo.upstreams.getById('up_sched_a'))?.state).toEqual({ quota: 42 });
  expect((await repo.upstreams.getById('up_sched_b'))?.state).toEqual({ quota: 99 });
});

test('skips disabled upstreams, zero-interval opt-outs, and registrations without runScheduledTask', async () => {
  const ran = vi.fn(async () => {});
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_disabled', kind: 'copilot', enabled: false, usageRefreshIntervalMinutes: 5 }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_opt_out', kind: 'copilot', enabled: true, usageRefreshIntervalMinutes: 0 }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_no_task', kind: 'custom', enabled: true, usageRefreshIntervalMinutes: 5 }),
  });

  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({ kind: 'copilot', runScheduledTask: ran }),
    createMockUpstreamRegistration({ kind: 'custom' }),
  ], async () => {
    await runUpstreamScheduledTasks('TEST');
  });

  expect(ran).not.toHaveBeenCalled();
});

test('locationless scheduled tasks still reach upstreams with colo-scoped-only egress policies', async () => {
  const blocked = new Error('connect rejected');
  initSocketDial({
    connect: async () => { throw blocked; },
    startTls: async () => { throw new Error('unexpected startTls'); },
    shouldConnectErrorFallbackToFetch: error => error === blocked,
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({
      id: 'up_scoped',
      kind: 'copilot',
      usageRefreshIntervalMinutes: 5,
      config: { baseUrl: 'https://scoped.example.com', apiKey: 'sk-scoped' },
      proxyFallbackList: [{ id: 'direct_fetch', colos: ['HKG'] }],
    }),
  });

  const registration = createMockUpstreamRegistration({
    kind: 'copilot',
    runScheduledTask: async (record, { fetcher, repo: runtimeRepo }) => {
      const cfg = record.config as { baseUrl: string };
      const doFetch = await fetcher(record);
      const res = await doFetch(`${cfg.baseUrl}/probe`, { method: 'GET', headers: {} });
      const data = await res.json() as { ok: boolean };
      await runtimeRepo.upstreams.saveState(record.id, () => ({ probed: data.ok }));
    },
  });

  await withMockUpstreamRegistrations([registration], async () => {
    await withMockedFetch(() => jsonResponse({ ok: true }), async () => {
      await runUpstreamScheduledTasks(null);
    });
  });

  expect((await repo.upstreams.getById('up_scoped'))?.state).toEqual({ probed: true });
});

test('isolates per-upstream failures and aggregates errors while letting healthy upstreams finish', async () => {
  const rootCause = new Error('probe failed');
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_fail', kind: 'chatgpt', usageRefreshIntervalMinutes: 5 }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_ok', kind: 'copilot', usageRefreshIntervalMinutes: 5 }),
  });

  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({
      kind: 'chatgpt',
      runScheduledTask: async () => { throw rootCause; },
    }),
    createMockUpstreamRegistration({
      kind: 'copilot',
      runScheduledTask: async (record, { repo: runtimeRepo }) => {
        await runtimeRepo.upstreams.saveState(record.id, () => ({ healthy: true }));
      },
    }),
  ], async () => {
    const caught = await runUpstreamScheduledTasks('TEST').catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(AggregateError);
    const errors = (caught as AggregateError).errors as Error[];
    expect(errors).toHaveLength(1);
    expect(errors[0]?.message).toContain('up_fail');
    expect(errors[0]?.cause).toBe(rootCause);
  });

  expect((await repo.upstreams.getById('up_ok'))?.state).toEqual({ healthy: true });
});

test('skips upstreams whose kind is not registered in upstreamRegistry', async () => {
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_missing_plugin', kind: 'unloaded-plugin', usageRefreshIntervalMinutes: 5 }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_present', kind: 'copilot', usageRefreshIntervalMinutes: 5 }),
  });

  const seen: string[] = [];
  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({
      kind: 'copilot',
      runScheduledTask: async record => {
        seen.push(record.id);
      },
    }),
  ], async () => {
    await runUpstreamScheduledTasks('TEST');
  });

  expect(seen).toEqual(['up_present']);
});

test('groups scheduled tasks by kind sequentially when withUpstreamKind is provided', async () => {
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_a1', kind: 'copilot', usageRefreshIntervalMinutes: 5 }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_b1', kind: 'chatgpt', usageRefreshIntervalMinutes: 5 }),
  });
  await repo.upstreams.insert({
    upstream: buildMockUpstreamRecord({ id: 'up_a2', kind: 'copilot', usageRefreshIntervalMinutes: 5 }),
  });

  const activeKinds = new Set<string>();
  const leasedKinds: string[] = [];
  const ranIds: string[] = [];
  let maxConcurrentKinds = 0;

  await withMockUpstreamRegistrations([
    createMockUpstreamRegistration({
      kind: 'copilot',
      runScheduledTask: async record => {
        expect(activeKinds.has('copilot')).toBe(true);
        ranIds.push(record.id);
      },
    }),
    createMockUpstreamRegistration({
      kind: 'chatgpt',
      runScheduledTask: async record => {
        expect(activeKinds.has('chatgpt')).toBe(true);
        ranIds.push(record.id);
      },
    }),
  ], async () => {
    await runUpstreamScheduledTasks('TEST', async (requirements, fn) => {
      const kinds = requirements.upstreams ?? [];
      for (const kind of kinds) {
        leasedKinds.push(kind);
        activeKinds.add(kind);
      }
      maxConcurrentKinds = Math.max(maxConcurrentKinds, activeKinds.size);
      try {
        return await fn();
      } finally {
        for (const kind of kinds) activeKinds.delete(kind);
      }
    });
  });

  expect(leasedKinds).toEqual(['copilot', 'chatgpt']);
  expect(maxConcurrentKinds).toBe(1);
  expect(ranIds.toSorted()).toEqual(['up_a1', 'up_a2', 'up_b1']);
});
