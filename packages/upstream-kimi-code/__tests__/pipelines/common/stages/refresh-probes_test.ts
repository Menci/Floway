import { afterEach, expect, test, vi } from 'vitest';

import { kimiCodeCommonFacts } from '../../../../src/pipelines/common/facts.ts';
import { createRefreshProbesStage } from '../../../../src/pipelines/common/stages/refresh-probes.ts';
import { config, record } from '../../../fixtures.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices } from '@floway-dev/test-utils';
import { toUpstreamSnapshot, type UpstreamServices, type UpstreamSnapshot } from '@floway-dev/upstream';

afterEach(() => { vi.restoreAllMocks(); });

test('refresh-probes detaches active probes on HTTP responses, forces on 403/429, skips null http, and preserves canary', async () => {
  const observed: Array<{ id: string; forceUsage: boolean }> = [];
  const canary = createResponseCanary(kimiCodeCommonFacts);
  const stage = createRefreshProbesStage({
    async refreshProbes(id, currentConfig, _fetcher, forceUsage) {
      expect(currentConfig).toEqual(config);
      observed.push({ id, forceUsage });
    },
  });

  for (const [http, expectedForce] of [
    [null, null],
    [{ status: 200, statusText: 'OK', headers: [], body: null }, false],
    [{ status: 400, statusText: 'Bad Request', headers: [], body: null }, false],
    [{ status: 403, statusText: 'Forbidden', headers: [], body: null }, true],
    [{ status: 429, statusText: 'Too Many Requests', headers: [], body: null }, true],
  ] as const satisfies ReadonlyArray<readonly [HttpResponseFact | null, boolean | null]>) {
    observed.length = 0;
    const background: Promise<unknown>[] = [];
    const ending = canary.space.defineStage({
      name: 'test.http',
      request: { needs: { upstream: required<UpstreamSnapshot>() } },
      return: { provides: { http: required<HttpResponseFact | null>() } },
      async execute() { return { http }; },
    });
    const pipeline = canary.space.compose('test.refresh-probes', {
      entry: { upstream: required<UpstreamSnapshot>() },
      exit: { http: required<HttpResponseFact | null>() },
      stages: [canary.assert, stage, canary.inject],
      ending,
    });
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => { background.push(work); },
    });
    const call = host.run(
      asEntry(pipeline),
      { upstream: toUpstreamSnapshot(record()) },
      { services: createTestUpstreamServices() },
    );
    await expect(call).resolves.toEqual({ http });
    host.discard(call);
    host.close();
    await Promise.all(background);

    if (expectedForce === null) {
      expect(background).toHaveLength(0);
      expect(observed).toEqual([]);
    } else {
      expect(background).toHaveLength(1);
      expect(observed).toEqual([{ id: 'up_kimi_code', forceUsage: expectedForce }]);
    }
  }
});

test.each(['refreshProbes', 'fetcher'] as const)(
  'refresh-probes logs detached %s failures without leaking credentials while preserving client delivery and original error identity',
  async failureSource => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = new Error(`detached ${failureSource} failure`);
    const http: HttpResponseFact = { status: 200, statusText: 'OK', headers: [], body: null };
    const canary = createResponseCanary(kimiCodeCommonFacts);
    const stage = createRefreshProbesStage({
      async refreshProbes() {
        if (failureSource === 'refreshProbes') throw failure;
      },
    });
    const ending = canary.space.defineStage({
      name: 'test.http',
      request: { needs: { upstream: required<UpstreamSnapshot>() } },
      return: { provides: { http: required<HttpResponseFact | null>() } },
      async execute() { return { http }; },
    });
    const pipeline = canary.space.compose(`test.refresh-probes.fail.${failureSource}`, {
      entry: { upstream: required<UpstreamSnapshot>() },
      exit: { http: required<HttpResponseFact | null>() },
      stages: [canary.assert, stage, canary.inject],
      ending,
    });

    const background: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: work => {
        background.push(work);
        void work.catch(() => {});
      },
    });
    const services: UpstreamServices = failureSource === 'fetcher'
      ? { fetcher: async () => { throw failure; } }
      : createTestUpstreamServices();

    const call = host.run(
      asEntry(pipeline),
      { upstream: toUpstreamSnapshot(record()) },
      { services },
    );
    await expect(call).resolves.toEqual({ http });
    host.discard(call);
    host.close();

    expect(background).toHaveLength(1);
    await expect(background[0]).rejects.toBe(failure);

    expect(warn).toHaveBeenCalledTimes(1);
    const logged = warn.mock.calls.flat().map(part => String(part)).join(' ');
    expect(logged).toContain('kimi-code.refresh-probes');
    expect(logged).toContain('Kimi Code probe refresh failed for up_kimi_code');
    expect(logged).toContain(failure.message);
    expect(logged).not.toContain(config.apiKey);
  },
);
