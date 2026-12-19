import { describe, test } from 'vitest';

import { loadAddressableSurfaces } from '../../src/listing/addressable.ts';
import { toPublicModel } from '../../src/models-load.ts';
import { createCatalogAccumulator, mergeIntoCatalog, sortByModelId } from '../../src/upstreams/catalog.ts';
import { enumerateModelCandidates as enumerateModelCandidatesRaw } from '../../src/upstreams/resolution.ts';
import { warmModelsForTest } from '../warm-models.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { buildMockUpstreamRecord, mockModelsResponse, setupAppTest, testAdminUser } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch as withMockedFetchRaw } from '@floway-dev/test-utils';
import type { UpstreamModelConfig } from '@floway-dev/upstream';
import { stubUpstreamModel } from '@floway-dev/upstream/testing';

const listCatalogModels = async (upstreamFilter: readonly string[] | null) => {
  const entries = (await loadAddressableSurfaces(testAdminUser, upstreamFilter)).callerAddressable.filter(entry => !entry.unlisted);
  return {
    entries,
    models: entries.map(entry => entry.model),
    upstreamsByPublicId: new Map(entries.map(entry => [entry.id, entry.upstreams] as const)),
  };
};

const withMockedFetch = <T>(
  handler: Parameters<typeof withMockedFetchRaw>[0],
  fn: () => Promise<T>,
): Promise<T> => withMockedFetchRaw(handler, async () => {
  await warmModelsForTest();
  return await fn();
});

const sortedIds = (ids: readonly string[]): string[] => sortByModelId(ids, id => id);

const enumerateModelCandidates = (
  input: Omit<Parameters<typeof enumerateModelCandidatesRaw>[0], 'subject'>,
) => enumerateModelCandidatesRaw({ subject: testAdminUser, ...input });

test('sortByModelId orders isolated single digits descending element by element', () => {
  // Digit arrays: claude-opus-4-7 [4,7], claude-sonnet-4-6 [4,6],
  // claude-opus-4-5 / claude-haiku-4-5 [4,5]. Within the [4,5] tie, lex
  // descending picks 'claude-opus-4-5' over 'claude-haiku-4-5'.
  assertEquals(sortedIds(['claude-opus-4-7', 'claude-opus-4-5', 'claude-haiku-4-5', 'claude-sonnet-4-6']), [
    'claude-opus-4-7',
    'claude-sonnet-4-6',
    'claude-opus-4-5',
    'claude-haiku-4-5',
  ]);
});

test('catalog assembly returns the merged catalog plus the per-id upstream index', async () => {
  const { repo } = await setupAppTest({ upstream: null });

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_remote',
    kind: 'copilot',
    name: 'Remote Upstream',
    sortOrder: 1,
    config: { baseUrl: 'https://remote.example.com', apiKey: 'sk-remote' },
  }));
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_hybrid',
    kind: 'custom',
    name: 'Hybrid Upstream',
    sortOrder: 2,
    config: { baseUrl: 'https://hybrid.example.com', apiKey: 'sk-hybrid' },
  }));
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_disabled',
    enabled: false,
    sortOrder: 50,
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'remote.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([
          {
            id: 'shared-model',
            display_name: 'Shared Model',
            endpoints: { anthropicMessages: {} },
          },
        ]));
      }
      if (url.hostname === 'hybrid.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([
          {
            id: 'shared-model',
            endpoints: { openaiChatCompletions: {} },
            generation: { image_detail_original: true },
          },
        ]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const { entries, models, upstreamsByPublicId } = await listCatalogModels(null);
      const entry = entries.find(candidate => candidate.id === 'shared-model');
      const model = models.find(candidate => candidate.id === 'shared-model');

      assertEquals(model?.display_name, 'Shared Model');
      // The merged endpoint surface is the OR of both upstreams' endpoint maps.
      assertEquals(model?.endpoints, { anthropicMessages: {}, openaiChatCompletions: {} });
      assertEquals(model?.kind, 'generation');
      assertEquals(model?.generation?.image_detail_original, false);
      assertEquals(model?.opaqueBlobCompatibilityScope, { bindToUpstream: true });
      assertEquals(model && toPublicModel(model).opaqueBlobCompatibilityScope, { bindToUpstream: true });
      // The reverse index lists every upstream that surfaced this id, in
      // enumeration order.
      assertEquals(upstreamsByPublicId.get('shared-model')?.map(p => p.id), ['up_remote', 'up_hybrid']);
      // Every contributing upstream keeps its own emitted `UpstreamModel`
      // verbatim under `entry.contributions` — merge unions the outer
      // `endpoints` without rewriting per-upstream capabilities.
      const byUpstream = new Map(entry?.contributions.map(c => [c.upstream.id, c.model]) ?? []);
      assertEquals([...byUpstream.keys()].sort(), ['up_hybrid', 'up_remote']);
      assertEquals(byUpstream.get('up_remote')?.endpoints, { anthropicMessages: {} });
      assertEquals(byUpstream.get('up_hybrid')?.endpoints, { openaiChatCompletions: {} });
      assertEquals(byUpstream.get('up_remote')?.generation?.image_detail_original, undefined);
      assertEquals(byUpstream.get('up_hybrid')?.generation?.image_detail_original, true);

      const resolved = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'shared-model', kind: 'generation' });
      assertEquals(resolved.candidates.map(m => m.upstream.id), ['up_remote', 'up_hybrid']);
      // Each match carries its own per-upstream endpoints — no merge.
      assertEquals(resolved.candidates[0]?.model.endpoints, { anthropicMessages: {} });
      assertEquals(resolved.candidates[1]?.model.endpoints, { openaiChatCompletions: {} });
    },
  );
});

test('disabledPublicModelIds hides models from the catalog and routing, per upstream', async () => {
  const { repo } = await setupAppTest({ upstream: null });

  const localManualUpstream = (over: { id: string; sortOrder: number; disabledPublicModelIds: string[] }) =>
    buildMockUpstreamRecord({
      id: over.id,
      kind: 'azure',
      name: over.id,
      sortOrder: over.sortOrder,
      disabledPublicModelIds: over.disabledPublicModelIds,
      proxyFallbackList: [],
    });
  const toManual = (models: { upstreamModelId: string; publicModelId?: string }[]): UpstreamModelConfig[] =>
    models.map(m => ({ ...m, kind: 'generation', endpoints: { openaiChatCompletions: {} } }));

  // up_a disables a solo model and a shared one (by public id, including a
  // publicModelId override); up_b still serves the shared id, enabled.
  await saveUpstreamForTest(repo.upstreams, localManualUpstream({
    id: 'up_a',
    sortOrder: 1,
    disabledPublicModelIds: ['gpt-solo', 'gpt-shared', 'gpt-override'],
  }), {
    manualModels: toManual([
      { upstreamModelId: 'gpt-keep' },
      { upstreamModelId: 'gpt-solo' },
      { upstreamModelId: 'gpt-shared' },
      { upstreamModelId: 'dep-x', publicModelId: 'gpt-override' },
    ]),
  });
  await saveUpstreamForTest(repo.upstreams, localManualUpstream({
    id: 'up_b',
    sortOrder: 2,
    disabledPublicModelIds: [],
  }), {
    manualModels: toManual([{ upstreamModelId: 'gpt-shared' }]),
  });

  await warmModelsForTest();
  const catalog = (await listCatalogModels(null)).models;
  assertEquals([...catalog.map(m => m.id)].sort(), ['gpt-keep', 'gpt-shared']);

  // The solo and override ids resolve to nothing (hidden + unroutable).
  assertEquals((await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'gpt-solo', kind: 'generation' })).candidates.length, 0);
  assertEquals((await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'gpt-override', kind: 'generation' })).candidates.length, 0);

  // The shared id survives because up_b allows it; only up_b binds it.
  const shared = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'gpt-shared', kind: 'generation' });
  assertEquals(shared.candidates.map(m => m.upstream.id), ['up_b']);

  // The untouched model still routes from up_a.
  const keep = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'gpt-keep', kind: 'generation' });
  assertEquals(keep.candidates.map(m => m.upstream.id), ['up_a']);
});

describe('catalog listing under modelPrefix', () => {
  test('listed=[prefixed] lists only the prefixed surface and routes the prefixed request to the upstream', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_prefixed',
      sortOrder: 1,
      config: { baseUrl: 'https://prefixed.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
      modelPrefix: { prefix: 'or/', addressable: ['prefixed'], listed: ['prefixed'] },
    }));

    await withMockedFetch(
      request => {
        const url = new URL(request.url);
        if (url.hostname === 'prefixed.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-4o', endpoints: { openaiChatCompletions: {} } }]));
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const catalog = (await listCatalogModels(null)).models;
        assertEquals(catalog.map(m => m.id), ['or/gpt-4o']);
        // Prefixed surface gets a synthesized display_name prepending the
        // upstream's display name so the dashboard tells the operator at a
        // glance which upstream a prefixed entry came from.
        assertEquals(catalog[0]?.display_name, 'Mock Upstream: gpt-4o');

        // Regression: with `listed: ['prefixed']` the catalog walk emits only
        // the prefixed surface, so a byId-based routing lookup against the
        // stripped bare id would miss. Routing must instead consult each
        // scoped upstream's own catalog, where the bare id is always present.
        const resolved = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'or/gpt-4o', kind: 'generation' });
        assertEquals(resolved.candidates.map(m => m.upstream.id), ['up_prefixed']);
        assertEquals(resolved.candidates[0]?.model.id, 'gpt-4o');

        // The bare-id request must NOT route to a prefix-only-addressable
        // upstream, regardless of routing path.
        const bare = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'gpt-4o', kind: 'generation' });
        assertEquals(bare.candidates.length, 0);
      },
    );
  });

  test('addressable=[unprefixed, prefixed] + listed=[prefixed] routes both surface forms', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_dual_addressable',
      sortOrder: 1,
      config: { baseUrl: 'https://dual.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
      modelPrefix: { prefix: 'or/', addressable: ['unprefixed', 'prefixed'], listed: ['prefixed'] },
    }));

    await withMockedFetch(
      request => {
        const url = new URL(request.url);
        if (url.hostname === 'dual.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-4o', endpoints: { openaiChatCompletions: {} } }]));
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const catalog = (await listCatalogModels(null)).models;
        assertEquals(catalog.map(m => m.id), ['or/gpt-4o']);

        const bare = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'gpt-4o', kind: 'generation' });
        assertEquals(bare.candidates.map(m => m.upstream.id), ['up_dual_addressable']);
        assertEquals(bare.candidates[0]?.model.id, 'gpt-4o');

        // The prefixed request enumerates both forms against `up_dual_addressable`:
        // the unprefixed lookup (`or/gpt-4o`) misses the upstream catalog, and
        // the prefix-stripped lookup (`gpt-4o`) hits — yielding a single match.
        const prefixed = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'or/gpt-4o', kind: 'generation' });
        assertEquals(prefixed.candidates.map(m => m.upstream.id), ['up_dual_addressable']);
        assertEquals(prefixed.candidates[0]?.model.id, 'gpt-4o');
      },
    );
  });

  // Regression for the three-upstream case the routing-primitive refactor was
  // motivated by. The same public id `aa/bb/gpt-5` is reachable through three
  // configured paths: an `aa/`-prefixed upstream whose catalog carries the id
  // `bb/gpt-5`, a longer `aa/bb/`-prefixed upstream whose catalog carries the
  // id `gpt-5`, and a bare upstream whose catalog literally carries
  // `aa/bb/gpt-5`. Every upstream must enumerate as an independent match —
  // an earlier iteration of the resolver returned only the first match and
  // would have shadowed two of them.
  test('three upstreams advertising the same public id via different paths all enumerate as matches', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_short_prefix',
      sortOrder: 1,
      config: { baseUrl: 'https://short.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
      modelPrefix: { prefix: 'aa/', addressable: ['prefixed'], listed: ['prefixed'] },
    }));
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_long_prefix',
      sortOrder: 2,
      config: { baseUrl: 'https://long.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
      modelPrefix: { prefix: 'aa/bb/', addressable: ['prefixed'], listed: ['prefixed'] },
    }));
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_bare',
      sortOrder: 3,
      config: { baseUrl: 'https://bare.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
    }));

    await withMockedFetch(
      request => {
        const url = new URL(request.url);
        if (url.hostname === 'short.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'bb/gpt-5', endpoints: { openaiChatCompletions: {} } }]));
        }
        if (url.hostname === 'long.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-5', endpoints: { openaiChatCompletions: {} } }]));
        }
        if (url.hostname === 'bare.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'aa/bb/gpt-5', endpoints: { openaiChatCompletions: {} } }]));
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const resolved = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'aa/bb/gpt-5', kind: 'generation' });
        assertEquals(resolved.candidates.map(m => m.upstream.id), ['up_short_prefix', 'up_long_prefix', 'up_bare']);
        assertEquals(resolved.candidates.map(m => m.model.id), ['bb/gpt-5', 'gpt-5', 'aa/bb/gpt-5']);
      },
    );
  });
});

test('mergeIntoCatalog unions reachable generation output modalities across contributing upstreams regardless of order', () => {
  const upText = { id: 'up_text', kind: 'custom' as const, name: 'Text', hue: 200 };
  const upImage = { id: 'up_image', kind: 'custom' as const, name: 'Image', hue: 120 };
  const textModel = stubUpstreamModel({
    id: 'hybrid-gen',
    kind: 'generation',
    endpoints: { openaiChatCompletions: {} },
    generation: { modalities: { input: ['text'], output: ['text'] } },
  });
  const imageModel = stubUpstreamModel({
    id: 'hybrid-gen',
    kind: 'generation',
    endpoints: { openaiImagesGenerations: {} },
    generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
  });

  const textFirst = createCatalogAccumulator();
  mergeIntoCatalog(textFirst, upText, textModel, 'hybrid-gen');
  mergeIntoCatalog(textFirst, upImage, imageModel, 'hybrid-gen');
  assertEquals(textFirst.byId.get('hybrid-gen')?.generation?.modalities?.output, ['text', 'image']);

  const imageFirst = createCatalogAccumulator();
  mergeIntoCatalog(imageFirst, upImage, imageModel, 'hybrid-gen');
  mergeIntoCatalog(imageFirst, upText, textModel, 'hybrid-gen');
  assertEquals(imageFirst.byId.get('hybrid-gen')?.generation?.modalities?.output, ['text', 'image']);
});
