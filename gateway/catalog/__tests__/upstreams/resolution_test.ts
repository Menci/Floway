import { describe, expect, test, vi } from 'vitest';

import { enumerateModelCandidates as enumerateModelCandidatesRaw } from '../../src/upstreams/resolution.ts';
import { warmModelsForTest } from '../warm-models.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { buildMockUpstreamRecord, mockModelsResponse, setupAppTest, testAdminUser } from '@floway-dev/gateway-runtime/testing';
import { assertEquals, jsonResponse, withMockedFetch as withMockedFetchRaw } from '@floway-dev/test-utils';

const withMockedFetch = <T>(
  handler: Parameters<typeof withMockedFetchRaw>[0],
  fn: () => Promise<T>,
): Promise<T> => withMockedFetchRaw(handler, async () => {
  await warmModelsForTest();
  return await fn();
});

const enumerateModelCandidates = (
  input: Omit<Parameters<typeof enumerateModelCandidatesRaw>[0], 'subject'>,
) => enumerateModelCandidatesRaw({ subject: testAdminUser, ...input });

test('a cold candidate read returns empty without triggering upstream I/O', async () => {
  const { repo } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord());
  const fetch = vi.fn(() => jsonResponse(mockModelsResponse([{ id: 'eventual-model' }])));

  await withMockedFetchRaw(
    fetch,
    async () => {
      const result = await enumerateModelCandidates({
        upstreamIds: null,
        randomizeUpstreams: false,
        model: 'eventual-model',
        kind: 'generation',
      });
      expect(result.candidates).toEqual([]);
      expect(result.sawModel).toBe(false);
    },
  );

  expect(fetch).not.toHaveBeenCalled();
});

test('randomizes upstream candidate groups without splitting or reordering a group', async () => {
  const { repo } = await setupAppTest({ upstream: null });
  for (const [id, name, sortOrder] of [['up_a', 'A', 1], ['up_b', 'B', 2]] as const) {
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id,
      name,
      sortOrder,
      config: { baseUrl: `https://${name.toLowerCase()}.example.com`, apiKey: `sk-${name.toLowerCase()}`, endpoints: { openaiChatCompletions: {} } },
      modelPrefix: { prefix: 'or/', addressable: ['unprefixed', 'prefixed'], listed: ['unprefixed', 'prefixed'] },
    }));
  }

  await withMockedFetch(
    request => {
      const hostname = new URL(request.url).hostname;
      if (hostname === 'a.example.com' || hostname === 'b.example.com') {
        return jsonResponse(mockModelsResponse([{ id: 'or/gpt-4o' }, { id: 'gpt-4o' }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const random = vi.spyOn(Math, 'random').mockReturnValue(0);
      try {
        const resolved = await enumerateModelCandidates({
          upstreamIds: null,
          randomizeUpstreams: true,
          model: 'or/gpt-4o',
          kind: 'generation',
        });
        assertEquals(
          resolved.candidates.map(candidate => `${candidate.model.id}@${candidate.upstream.id}`),
          ['or/gpt-4o@up_b', 'gpt-4o@up_b', 'or/gpt-4o@up_a', 'gpt-4o@up_a'],
        );
        expect(random).toHaveBeenCalledOnce();
      } finally {
        random.mockRestore();
      }
    },
  );
});

test('enumerateModelCandidates: healthy upstream still resolves alongside a rejecting one', async () => {
  const { repo } = await setupAppTest({ upstream: null });

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_broken',
    name: 'Broken upstream',
    sortOrder: 1,
    config: { baseUrl: 'https://broken.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
  }));
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_ok',
    name: 'Healthy upstream',
    sortOrder: 2,
    config: { baseUrl: 'https://ok.example.com', apiKey: 'sk-x', endpoints: { openaiChatCompletions: {} } },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'broken.example.com' && url.pathname === '/models') {
        return jsonResponse({ error: 'upstream went down' }, 502);
      }
      if (url.hostname === 'ok.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'ok-model', endpoints: { openaiChatCompletions: {} } }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const resolvedExisting = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'ok-model', kind: 'generation' });
      assertEquals(resolvedExisting.candidates.map(m => m.upstream.id), ['up_ok']);
      assertEquals(resolvedExisting.candidates[0]?.model.id, 'ok-model');

      const resolvedMissing = await enumerateModelCandidates({ upstreamIds: null, randomizeUpstreams: false, model: 'unknown-model', kind: 'generation' });
      assertEquals(resolvedMissing.candidates.length, 0);
    },
  );
});

// The alias walk visits every target, tags each real-catalog candidate
// with that target's rule overlay, flattens across targets in `selection`
// order, and dedups by (model, upstream, rules). Two targets pointing at
// the same real model with the same rules collapse; the same pair with
// distinct rules stays as two candidates so both can be attempted.
describe('enumerateModelCandidates alias walk (flat + dedup)', () => {
  const aliasCommon = {
    displayName: null,
    visibleInModelsList: true,
    announcedMetadata: null,
    sortOrder: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  } as const;

  const buildCatalogFetch = (byModel: Record<string, readonly string[]>) => (request: Request): Response => {
    const url = new URL(request.url);
    if (url.hostname === 'a.example.com' && url.pathname === '/models') {
      return jsonResponse(mockModelsResponse(byModel.up_a.map(id => ({ id }))));
    }
    if (url.hostname === 'b.example.com' && url.pathname === '/models') {
      return jsonResponse(mockModelsResponse(byModel.up_b.map(id => ({ id }))));
    }
    throw new Error(`Unhandled fetch ${request.url}`);
  };

  const seedUpstreams = async (repo: Awaited<ReturnType<typeof setupAppTest>>['repo']): Promise<void> => {
    await repo.upstreams.deleteAll();
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_a',
      name: 'A',
      sortOrder: 1,
      config: { baseUrl: 'https://a.example.com', apiKey: 'sk-a', endpoints: { openaiChatCompletions: {} } },
    }));
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_b',
      name: 'B',
      sortOrder: 2,
      config: { baseUrl: 'https://b.example.com', apiKey: 'sk-b', endpoints: { openaiChatCompletions: {} } },
    }));
  };

  test('keeps the first representative in its original position when duplicate bindings are interleaved', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await seedUpstreams(repo);
    await repo.modelAliases.insert({
      id: 'alias_interleaved-duplicates',
      name: 'interleaved-duplicates',
      kind: 'generation',
      selection: 'first-available',
      targets: [
        { target_model_id: 'gpt-5', rules: { reasoning: { effort: 'low' } } },
        { target_model_id: 'claude', rules: { reasoning: { effort: 'high' } } },
        { target_model_id: 'gpt-5', rules: { reasoning: { effort: 'low' } } },
      ],
      ...aliasCommon,
    });

    await withMockedFetch(
      buildCatalogFetch({ up_a: ['gpt-5'], up_b: ['claude'] }),
      async () => {
        const resolved = await enumerateModelCandidates({
          upstreamIds: null,
          randomizeUpstreams: false,
          model: 'interleaved-duplicates',
          kind: 'generation',
        });
        expect(resolved.candidates.map(candidate => ({
          binding: `${candidate.model.id}@${candidate.upstream.id}`,
          effort: candidate.rules?.reasoning?.effort,
        }))).toEqual([
          { binding: 'gpt-5@up_a', effort: 'low' },
          { binding: 'claude@up_b', effort: 'high' },
        ]);
      },
    );
  });

  test('generation alias resolves mixed image and text generation targets while skipping non-generation targets and mismatches', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await seedUpstreams(repo);
    await repo.modelAliases.insert({
      id: 'alias_art',
      name: 'art-model',
      kind: 'generation',
      selection: 'first-available',
      targets: [
        { target_model_id: 'text-embedding-3-large', rules: {} },
        { target_model_id: 'gpt-image-2', rules: {} },
        { target_model_id: 'gemini-3.1-flash-image', rules: {} },
      ],
      ...aliasCommon,
    });

    await withMockedFetch(
      request => {
        const url = new URL(request.url);
        if (url.hostname === 'a.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([
            { id: 'text-embedding-3-large', kind: 'embedding', endpoints: { openaiEmbeddings: {} } },
            {
              id: 'gpt-image-2',
              kind: 'generation',
              generation: { modalities: { input: ['text', 'image'], output: ['image'] } },
              endpoints: { openaiImagesGenerations: {} },
            },
          ]));
        }
        if (url.hostname === 'b.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([
            {
              id: 'gemini-3.1-flash-image',
              kind: 'generation',
              generation: { modalities: { input: ['text', 'image'], output: ['text', 'image'] } },
              endpoints: { geminiGenerateContent: {} },
            },
          ]));
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        const forGeneration = await enumerateModelCandidates({
          upstreamIds: null,
          randomizeUpstreams: false,
          model: 'art-model',
          kind: 'generation',
        });
        expect(forGeneration.candidates.map(candidate => candidate.model.id)).toEqual([
          'gpt-image-2',
          'gemini-3.1-flash-image',
        ]);

        const forEmbedding = await enumerateModelCandidates({
          upstreamIds: null,
          randomizeUpstreams: false,
          model: 'art-model',
          kind: 'embedding',
        });
        expect(forEmbedding.candidates).toEqual([]);
        expect(forEmbedding.sawModel).toBe(true);
      },
    );
  });
});
