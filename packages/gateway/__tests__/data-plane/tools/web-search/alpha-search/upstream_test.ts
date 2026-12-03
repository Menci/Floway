import { beforeEach, expect, test, vi } from 'vitest';

import { initRepo } from '../../../../../src/repo/index.ts';
import { InMemoryRepo } from '../../../../repo/memory.ts';
import { assertEquals, assertExists, stubModelCandidate, stubUpstream } from '@floway-dev/test-utils';
import type { InboundHeaderMatcher, ModelCandidate } from '@floway-dev/upstream';

let resolvedCandidate: ModelCandidate | undefined;
vi.mock('../../../../../src/data-plane/upstreams/resolution.ts', async importOriginal => {
  const original = await importOriginal<typeof import('../../../../../src/data-plane/upstreams/resolution.ts')>();
  return {
    ...original,
    enumerateModelCandidates: vi.fn(async () => ({
      candidates: resolvedCandidate === undefined ? [] : [resolvedCandidate],
      sawModel: resolvedCandidate !== undefined,
    })),
  };
});

beforeEach(() => {
  initRepo(new InMemoryRepo());
});

const { AlphaSearchModelNotFoundError, resolveAlphaSearchDispatcher } = await import('../../../../../src/data-plane/tools/web-search/alpha-search/upstream.ts');

const context: Parameters<typeof resolveAlphaSearchDispatcher>[0] = {
  config: { upstreamId: 'search-upstream', model: 'search-model' },
  subject: { id: 1, username: 'admin', passwordHash: null, isAdmin: true, createdAt: '', deletedAt: null },
  upstreamIds: null,
  scheduler: promise => { void promise; },
  runtimeLocation: 'TEST',
};

const dispatcherFor = async (kind: 'chatgpt' | 'custom', inboundHeaderAllowlist: readonly InboundHeaderMatcher[] = []) => {
  let observedHeaders: Headers | undefined;
  const base = stubModelCandidate();
  const upstream = {
    ...base.upstream,
    upstreamId: context.config.upstreamId,
    kind,
    inboundHeaderAllowlist,
    instance: stubUpstream({
      callAlphaSearch: async (_model, _body, _signal, opts) => {
        observedHeaders = opts.headers;
        return { http: new Response('{}'), modelKey: 'search-model' };
      },
    }),
  };
  resolvedCandidate = stubModelCandidate({ upstream });
  const dispatcher = await resolveAlphaSearchDispatcher(context);
  return { dispatcher, observedHeaders: () => observedHeaders };
};

test('Alpha Search reports a missing model when the selection has no permitted candidate', async () => {
  resolvedCandidate = undefined;
  await expect(resolveAlphaSearchDispatcher(context)).rejects.toBeInstanceOf(AlphaSearchModelNotFoundError);
});

test('Alpha Search rejects unsupported providers as configuration failures', async () => {
  const candidate = stubModelCandidate();
  resolvedCandidate = { ...candidate, upstream: { ...candidate.upstream, upstreamId: context.config.upstreamId, kind: 'copilot' } };
  await expect(resolveAlphaSearchDispatcher(context)).rejects.toThrow();
});

test('ChatGPT Alpha Search receives only its declared turn metadata', async () => {
  const { dispatcher, observedHeaders } = await dispatcherFor('chatgpt', ['x-codex-turn-metadata']);
  await dispatcher({}, undefined, new Headers({
    authorization: 'Bearer secret',
    'x-codex-turn-metadata': '{"turn_id":"turn-1"}',
    'x-debug': 'discard',
  }));

  const headers = observedHeaders();
  assertExists(headers);
  assertEquals(Object.fromEntries(headers), {
    'x-codex-turn-metadata': '{"turn_id":"turn-1"}',
  });
});
