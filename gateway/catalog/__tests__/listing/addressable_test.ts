import { describe, expect, test } from 'vitest';

import { loadAddressableSurfaces } from '../../src/listing/addressable.ts';
import { warmModelsForTest } from '../warm-models.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { buildMockUpstreamRecord, mockModelsResponse, setupAppTest, testAdminUser } from '@floway-dev/gateway-runtime/testing';
import { jsonResponse, withMockedFetch } from '@floway-dev/test-utils';

const enumerateAddressableModelIds = async (
  upstreamFilter: readonly string[] | null,
) => (await loadAddressableSurfaces(testAdminUser, upstreamFilter)).callerAddressable;

describe('enumerateAddressableModelIds', () => {
  test('emits the addressable-only prefix form whenever modelPrefix.addressable ⊋ modelPrefix.listed', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      id: 'up_prefixed',
      // Listed only as `pref/gpt-5.4`, but the bare `gpt-5.4` form remains
      // addressable for clients that still talk to the upstream by its raw
      // public id.
      modelPrefix: { prefix: 'pref/', addressable: ['unprefixed', 'prefixed'], listed: ['prefixed'] },
    }));

    await withMockedFetch(
      request => {
        const url = new URL(request.url);
        if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
          return jsonResponse(mockModelsResponse([{ id: 'gpt-5.4', endpoints: { openaiChatCompletions: {} } }]));
        }
        throw new Error(`Unhandled fetch ${request.url}`);
      },
      async () => {
        await warmModelsForTest();
        const surface = await enumerateAddressableModelIds(null);
        const byId = new Map(surface.map(e => [e.id, e]));
        expect(byId.get('pref/gpt-5.4')?.unlisted).toBeUndefined();
        expect(byId.get('gpt-5.4')?.unlisted).toBe(true);
        // Both forms share the same merged capability metadata while each
        // carries its own addressable id.
        const bare = byId.get('gpt-5.4')?.model;
        const prefixed = byId.get('pref/gpt-5.4')?.model;
        expect(bare?.id).toBe('gpt-5.4');
        expect(prefixed?.id).toBe('pref/gpt-5.4');
        expect({ ...bare, id: 'pref/gpt-5.4', display_name: prefixed?.display_name }).toStrictEqual(prefixed);
      },
    );
  });

  test('keeps an entirely unlisted model addressable from its cached metadata', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
      modelPrefix: { prefix: 'private/', addressable: ['unprefixed', 'prefixed'], listed: [] },
    }));

    await withMockedFetch(
      () => jsonResponse(mockModelsResponse([{ id: 'hidden-model', endpoints: { openaiChatCompletions: {} } }])),
      async () => {
        await warmModelsForTest();
        const surface = await enumerateAddressableModelIds(null);
        expect(surface.map(entry => ({ id: entry.id, unlisted: entry.unlisted }))).toEqual([
          { id: 'hidden-model', unlisted: true },
          { id: 'private/hidden-model', unlisted: true },
        ]);
        expect(surface[0]?.contributions.map(c => c.upstream.id)).toEqual(['up_mock']);
      },
    );
  });

  test('merges unlisted addressable contributions from upstreams sharing an id', async () => {
    const { repo } = await setupAppTest({ upstream: null });
    const first = buildMockUpstreamRecord({
      id: 'up_first',
      modelPrefix: { prefix: 'private/', addressable: ['unprefixed', 'prefixed'], listed: [] },
    });
    const second = buildMockUpstreamRecord({
      id: 'up_second',
      modelPrefix: { prefix: 'private/', addressable: ['unprefixed', 'prefixed'], listed: [] },
      config: { ...first.config as object, baseUrl: 'https://second.example.com', endpoints: { openaiEmbeddings: {} } },
    });
    await saveUpstreamForTest(repo.upstreams, first);
    await saveUpstreamForTest(repo.upstreams, second);

    await withMockedFetch(
      request => jsonResponse(mockModelsResponse([
        { id: 'shared', kind: new URL(request.url).hostname === 'second.example.com' ? 'embedding' : 'generation' },
      ])),
      async () => {
        await warmModelsForTest();
        const surface = await enumerateAddressableModelIds(null);
        expect(surface.map(entry => entry.id)).toEqual(['shared', 'private/shared']);
        for (const entry of surface) {
          expect(entry.unlisted).toBe(true);
          expect(entry.upstreams.map(upstream => upstream.id)).toEqual(['up_first', 'up_second']);
          expect(entry.contributions.map(c => c.upstream.id)).toEqual(['up_first', 'up_second']);
          expect(entry.model.endpoints).toMatchObject({ openaiChatCompletions: {}, openaiEmbeddings: {} });
          expect(entry.model.kind).toBe('embedding');
        }
      },
    );
  });
});
