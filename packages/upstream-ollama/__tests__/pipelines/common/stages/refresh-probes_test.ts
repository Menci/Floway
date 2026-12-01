import { expect, test, vi } from 'vitest';

import { createRefreshProbes } from '../../../../src/pipelines/common/stages/refresh-probes.ts';
import type { OllamaActiveUsageService } from '../../../../src/service.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { asEntry, createHostScope, defineFacts, required } from '@floway-dev/pipeline';
import { createResponseCanary, createTestUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/test-utils';
import type { UpstreamServices, UpstreamSnapshot } from '@floway-dev/upstream';

const baseSpace = defineFacts<{ upstream: UpstreamSnapshot }, { http: HttpResponseFact | null }, UpstreamServices>();

const runRefreshStage = (
  activeUsage: OllamaActiveUsageService,
  upstream: UpstreamSnapshot,
  responseHttp: HttpResponseFact | null,
  signal = new AbortController().signal,
) => {
  const canary = createResponseCanary(baseSpace);
  const terminal = canary.space.defineStage({
    name: 'test.terminal',
    request: { needs: { upstream: required<UpstreamSnapshot>() } },
    return: { provides: { http: required<HttpResponseFact | null>() } },
    async execute() {
      return { http: responseHttp };
    },
  });
  const pipeline = canary.space.compose('test.refresh-probes', {
    entry: { upstream: required<UpstreamSnapshot>() },
    exit: { http: required<HttpResponseFact | null>() },
    stages: [canary.assert, createRefreshProbes(activeUsage), canary.inject],
    ending: terminal,
  });
  const background: Promise<unknown>[] = [];
  const host = createHostScope({
    signal,
    waitUntil(work) {
      background.push(work);
      void work.catch(() => {});
    },
  });
  const call = host.run(asEntry(pipeline), { upstream }, { services: createTestUpstreamServices() });
  return { host, call, background };
};

test('skips active probes when http is null or cloudUsage is disabled and preserves the response canary', async () => {
  const activeUsage: OllamaActiveUsageService = {
    refreshUsage: vi.fn(async () => {}),
    refreshAccount: vi.fn(async () => {}),
  };

  const cloud = stubUpstreamSnapshot({
    id: 'up-cloud',
    kind: 'ollama',
    config: { baseUrl: 'https://ollama.com', apiKey: 'secret-key', cloudUsage: true },
  });
  const dialFailed = runRefreshStage(activeUsage, cloud, null);
  expect(await dialFailed.call).toEqual({ http: null });
  dialFailed.host.discard(dialFailed.call);
  dialFailed.host.close();
  expect(dialFailed.background).toHaveLength(0);

  const disabled = stubUpstreamSnapshot({
    id: 'up-local',
    kind: 'ollama',
    config: { baseUrl: 'http://127.0.0.1:11434', cloudUsage: false },
  });
  const okHttp: HttpResponseFact = { status: 200, statusText: 'OK', headers: [], body: null };
  const localRun = runRefreshStage(activeUsage, disabled, okHttp);
  expect(await localRun.call).toEqual({ http: okHttp });
  localRun.host.discard(localRun.call);
  localRun.host.close();
  expect(localRun.background).toHaveLength(0);

  expect(activeUsage.refreshUsage).not.toHaveBeenCalled();
  expect(activeUsage.refreshAccount).not.toHaveBeenCalled();
});

test('detaches both probes on 429 independently of request abort, logs structured fields without credentials, and rethrows to waitUntil', async () => {
  const usage = Promise.withResolvers<void>();
  const account = Promise.withResolvers<void>();
  const activeUsage: OllamaActiveUsageService = {
    refreshUsage: vi.fn(() => usage.promise),
    refreshAccount: vi.fn(() => account.promise),
  };
  const controller = new AbortController();
  const cloud = stubUpstreamSnapshot({
    id: 'up-cloud-429',
    kind: 'ollama',
    config: { baseUrl: 'https://ollama.com', apiKey: 'super-secret-api-key', cloudUsage: true },
  });
  const rateLimited: HttpResponseFact = { status: 429, statusText: 'Too Many Requests', headers: [['retry-after', '5']], body: null };
  const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const { host, call, background } = runRefreshStage(activeUsage, cloud, rateLimited, controller.signal);
    expect(await call).toEqual({ http: rateLimited });
    host.discard(call);
    host.close();

    expect(activeUsage.refreshUsage).toHaveBeenCalledWith(
      { id: 'up-cloud-429', config: { baseUrl: 'https://ollama.com', apiKey: 'super-secret-api-key', cloudUsage: true } },
      expect.any(Function),
    );
    expect(activeUsage.refreshAccount).toHaveBeenCalledOnce();
    expect(background).toHaveLength(2);

    controller.abort(new Error('client finished'));
    const failure = new Error('storage unavailable', { cause: new Error('disk full') });
    const usageRejection = expect(background[0]).rejects.toBe(failure);
    usage.reject(failure);
    account.resolve();
    await usageRejection;
    await background[1];

    expect(warnSpy).toHaveBeenCalledOnce();
    const formatted = String(warnSpy.mock.calls[0]?.[0] ?? '');
    expect(formatted).toContain('Ollama active probe failed');
    expect(formatted).toContain('up-cloud-429');
    expect(formatted).toContain('usage');
    expect(formatted).not.toContain('super-secret-api-key');
  } finally {
    warnSpy.mockRestore();
  }
});
