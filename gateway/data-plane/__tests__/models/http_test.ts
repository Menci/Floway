import { gunzipSync, zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import { expect, test } from 'vitest';

import type { OmpModel } from '../../src/models/omp-catalog.ts';
import { buildMockUpstreamRecord, mockModelsResponse, requestAppWithWarmModels, setupAppTest } from '../test-utils/app.ts';
import { saveUpstreamForTest } from '@floway-dev/gateway-repo/testing';
import { getHttpContentEncoders, initHttpContentEncoders } from '@floway-dev/platform';
import { jsonResponse, withMockedFetch, assertEquals } from '@floway-dev/test-utils';
import type { ModelKind } from '@floway-dev/upstream-shared';

test('/v1/models returns merged model list from multiple upstreams', async () => {
  const { repo, apiKey } = await setupAppTest();

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_oai',
    name: 'Test OpenAI',
    sortOrder: 100,
    config: {
      baseUrl: 'https://oai.example.com',
      apiKey: 'sk-test',
      endpoints: { openaiChatCompletions: {} },
      modelsFetch: { enabled: true },
    },
  }));

  await withMockedFetch(
    request => {
      const url = new URL(request.url);

      if (url.pathname === '/models' && url.hostname === 'mock-upstream.example.com') {
        return jsonResponse(
          mockModelsResponse([
            {
              id: 'claude-sonnet-4',
              display_name: 'Claude Sonnet 4',
              endpoints: { anthropicMessages: {} },
            },
          ]),
        );
      }
      if (url.pathname === '/models' && url.hostname === 'oai.example.com') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }]));
      }

      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key },
      });

      assertEquals(response.status, 200);
      const body = (await response.json()) as {
        object: string;
        data: Array<{
          id: string;
          object?: string;
          type?: string;
          display_name?: string;
          kind?: ModelKind;
          limits?: Record<string, number>;
        }>;
      };
      assertEquals(body.object, 'list');

      const ids = body.data.map(m => m.id);
      assertEquals(ids.includes('claude-sonnet-4'), true);
      assertEquals(ids.includes('gpt-4o'), true);
      assertEquals(ids.includes('gpt-4o-mini'), true);

      const claude = body.data.find(m => m.id === 'claude-sonnet-4')!;
      // Superset DTO: OpenAI's object + Anthropic's type + Anthropic's display_name
      // + our extras. Only `PublicModel` fields reach the wire.
      assertEquals(claude.object, 'model');
      assertEquals(claude.type, 'model');
      assertEquals(claude.display_name, 'Claude Sonnet 4');
      assertEquals(claude.kind, 'generation');
      assertEquals(claude.limits, {});

      const anthropicResponse = await requestAppWithWarmModels('/models', {
        headers: { 'x-api-key': apiKey.key },
      });
      assertEquals(anthropicResponse.status, 200);
      assertEquals(await anthropicResponse.json(), body);
    },
  );
});

test('/v1/models secret-free listing survives a failing upstream catalog', async () => {
  const { repo, apiKey } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_http_secret_provider',
    name: 'HTTP Secret Provider',
    sortOrder: 100,
    config: {
      baseUrl: 'https://http-secret.example.com',
      apiKey: 'sk-secret',
      endpoints: { openaiChatCompletions: {} },
      modelsFetch: { enabled: true },
    },
  }));

  await withMockedFetch(
    () => new Response('secret upstream body: up_http_secret_provider', {
      status: 403,
      headers: { 'content-type': 'text/plain', 'x-upstream-id': 'up_http_secret_provider' },
    }),
    async () => {
      const response = await requestAppWithWarmModels('/v1/models', { headers: { 'x-api-key': apiKey.key } });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('x-upstream-id'), null);
      assertEquals(JSON.stringify(await response.json()).includes('secret upstream body'), false);
    },
  );
});

test('/v1/models appends visible aliases with their aliasedFrom block and folds alias-id collisions onto the alias entry', async () => {
  const { repo, apiKey } = await setupAppTest();
  await repo.modelAliases.deleteAll();
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_oai',
    name: 'Test OpenAI',
    sortOrder: 100,
    config: {
      baseUrl: 'https://oai.example.com',
      apiKey: 'sk-test',
      endpoints: { openaiChatCompletions: {} },
      modelsFetch: { enabled: true },
    },
  }));
  // Two aliases: one shadows a real id (`gpt-4o`) so the alias entry must
  // replace the catalog entry; one points at a real id under a brand-new
  // name (`gpt-fast`).
  await repo.modelAliases.insert({
    id: 'alias_gpt-4o',
    name: 'gpt-4o',
    kind: 'generation',
    selection: 'first-available',
    displayName: null,
    visibleInModelsList: true,
    targets: [{ target_model_id: 'gpt-4o', rules: { reasoning: { effort: 'low' } } }],
    announcedMetadata: null,
    sortOrder: 1,
    createdAt: '2026-06-26T00:00:00.000Z',
    updatedAt: '2026-06-26T00:00:00.000Z',
  });
  await repo.modelAliases.insert({
    id: 'alias_gpt-fast',
    name: 'gpt-fast',
    kind: 'generation',
    selection: 'first-available',
    displayName: 'Operator Fast',
    visibleInModelsList: true,
    targets: [{ target_model_id: 'gpt-4o-mini', rules: {} }],
    announcedMetadata: null,
    sortOrder: 0,
    createdAt: '2026-06-26T00:00:00.000Z',
    updatedAt: '2026-06-26T00:00:00.000Z',
  });
  await repo.modelAliases.insert({
    id: 'alias_hidden-alias',
    name: 'hidden-alias',
    kind: 'generation',
    selection: 'first-available',
    displayName: null,
    visibleInModelsList: false,
    targets: [{ target_model_id: 'gpt-4o', rules: {} }],
    announcedMetadata: null,
    sortOrder: 2,
    createdAt: '2026-06-26T00:00:00.000Z',
    updatedAt: '2026-06-26T00:00:00.000Z',
  });

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/models' && url.hostname === 'mock-upstream.example.com') {
        return jsonResponse(mockModelsResponse([]));
      }
      if (url.pathname === '/models' && url.hostname === 'oai.example.com') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-4o' }, { id: 'gpt-4o-mini' }]));
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const response = await requestAppWithWarmModels('/v1/models', { headers: { 'x-api-key': apiKey.key } });
      assertEquals(response.status, 200);
      const body = (await response.json()) as { data: Array<{ id: string; display_name: string; aliasedFrom?: { selection: string } }> };
      const ids = body.data.map(model => model.id);

      // Real `gpt-4o` is replaced by the alias of the same name; the alias
      // entry sits where the catalog ordering placed it. `gpt-4o-mini`
      // (still a real id) stays first, and the two visible aliases land
      // after the real-only entries.
      assertEquals(ids.includes('gpt-4o-mini'), true);
      assertEquals(ids.filter(id => id === 'gpt-4o').length, 1);
      assertEquals(ids.includes('hidden-alias'), false);

      const collided = body.data.find(model => model.id === 'gpt-4o')!;
      assertEquals(collided.aliasedFrom !== undefined, true);
      assertEquals(collided.aliasedFrom?.selection, 'first-available');
      assertEquals(collided.display_name, 'gpt-4o (low effort)');

      const fast = body.data.find(model => model.id === 'gpt-fast')!;
      assertEquals(fast.aliasedFrom !== undefined, true);
      assertEquals(fast.display_name, 'Operator Fast');
    },
  );
});

// Claude Code CLI's `/model` picker discovers gateway-served models by GET
// /v1/models?limit=1000. Its `[1m]` suffix — which flips a pick to the
// 1M-context window — only reaches the picker when the discovered id
// carries the suffix, and the CLI does not synthesize the variant on
// discovered ids in gateway mode. So the handler rewrites 1M-capable ids
// on the wire only for callers that identify as the Claude Code CLI, and
// translates the payload into the official Anthropic /v1/models shape
// (`{data, first_id, has_more, last_id}` with `ModelInfo` rows).
// Non-Claude-Code callers still see Floway's PublicModel superset.
test('/v1/models serves Anthropic-shape rows with a [1m] suffix on 1M-capable ids to Claude Code CLI callers', async () => {
  const { apiKey } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.pathname === '/models' && url.hostname === 'mock-upstream.example.com') {
        return jsonResponse(
          mockModelsResponse([
            {
              id: 'claude-opus-4-7',
              display_name: 'Claude Opus 4.7',
              endpoints: { anthropicMessages: {} },
              limits: {
                max_context_window_tokens: 1_000_000,
                max_output_tokens: 128_000,
              },
            },
            {
              id: 'claude-haiku-4-5',
              display_name: 'Claude Haiku 4.5',
              endpoints: { anthropicMessages: {} },
              limits: {
                max_context_window_tokens: 200_000,
                max_output_tokens: 64_000,
              },
            },
          ]),
        );
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const claudeCodeResp = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key, 'user-agent': 'claude-code/2.1.206' },
      });
      assertEquals(claudeCodeResp.status, 200);
      const claudeCodeBody = (await claudeCodeResp.json()) as {
        object?: unknown;
        first_id: string | null;
        has_more: boolean;
        last_id: string | null;
        data: Array<{
          id: string;
          type: string;
          display_name: string;
          created_at: string;
          max_input_tokens: number | null;
          max_tokens: number | null;
          capabilities: unknown;
          // Floway superset leftovers that must not reach the wire in this branch.
          object?: unknown;
          kind?: unknown;
          endpoints?: unknown;
          limits?: unknown;
          pricing?: unknown;
          generation?: unknown;
        }>;
      };
      // Anthropic envelope: no `object` field, has_more literal false,
      // container edges reflect the rewritten id order (Copilot merges in
      // input order, so `claude-opus-4.7` lands first).
      assertEquals(claudeCodeBody.object, undefined);
      assertEquals(claudeCodeBody.has_more, false);
      assertEquals(claudeCodeBody.first_id, 'claude-opus-4-7[1m]');
      assertEquals(claudeCodeBody.last_id, 'claude-haiku-4-5');

      // 1M model gains the suffix; display_name and token limits mirror
      // upstream, so the picker keeps rendering the original label and
      // downstream Anthropic-shape consumers still see accurate windows.
      const opus = claudeCodeBody.data.find(m => m.display_name === 'Claude Opus 4.7')!;
      assertEquals(opus.id, 'claude-opus-4-7[1m]');
      assertEquals(opus.type, 'model');
      assertEquals(opus.max_input_tokens, 1_000_000);
      assertEquals(opus.max_tokens, 128_000);
      // `capabilities` is intentionally null: Floway does not track every
      // dimension the SDK declares; nulling out is honest, and the CLI
      // strips the field anyway.
      assertEquals(opus.capabilities, null);
      // Unknown upstream release date collapses to the epoch sentinel.
      assertEquals(opus.created_at, '1970-01-01T00:00:00Z');
      // Floway superset fields are dropped from this branch.
      assertEquals(opus.object, undefined);
      assertEquals(opus.kind, undefined);
      assertEquals(opus.endpoints, undefined);
      assertEquals(opus.limits, undefined);
      assertEquals(opus.pricing, undefined);
      assertEquals(opus.generation, undefined);

      // 200K model stays bare and carries the same Anthropic-shape fields.
      const haiku = claudeCodeBody.data.find(m => m.display_name === 'Claude Haiku 4.5')!;
      assertEquals(haiku.id, 'claude-haiku-4-5');
      assertEquals(haiku.max_input_tokens, 200_000);
      assertEquals(haiku.max_tokens, 64_000);

      // Non-Claude-Code caller: Floway's PublicModel superset is unchanged.
      const openAiResp = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key, 'user-agent': 'openai-python/1.42.0' },
      });
      assertEquals(openAiResp.status, 200);
      const openAiBody = (await openAiResp.json()) as {
        object: string;
        first_id: string | null;
        last_id: string | null;
        data: Array<{ id: string; kind?: string; limits?: Record<string, number>; type?: string; display_name?: string }>;
      };
      assertEquals(openAiBody.object, 'list');
      assertEquals(openAiBody.data.map(m => m.id).sort(), ['claude-haiku-4-5', 'claude-opus-4-7']);
      assertEquals(openAiBody.first_id, 'claude-opus-4-7');
      assertEquals(openAiBody.last_id, 'claude-haiku-4-5');
      const openAiOpus = openAiBody.data.find(m => m.id === 'claude-opus-4-7')!;
      // Superset fields (kind, limits) still present on the default branch.
      assertEquals(openAiOpus.kind, 'generation');
      assertEquals(openAiOpus.limits?.max_context_window_tokens, 1_000_000);
    },
  );
});

test('/v1/models keeps the configured public endpoint when OMP connects through a reverse proxy', async () => {
  const { repo, apiKey } = await setupAppTest({ upstream: null });
  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    config: {
      baseUrl: 'https://upstream.example',
      apiKey: 'upstream-key',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [
      { upstreamModelId: 'response-model', kind: 'generation', endpoints: { openaiResponses: {} }, generation: { reasoning: { effort: { supported: ['low'], default: 'low' } } } },
      { upstreamModelId: 'budget-model', kind: 'generation', endpoints: { anthropicMessages: {} }, generation: { reasoning: { budget_tokens: { min: 1024 } } } },
    ],
  });
  await withMockedFetch(() => { throw new Error('configured models require no upstream fetch'); }, async () => {
    const endpoint = 'https://public.example/gateway';
    const response = await requestAppWithWarmModels(`http://internal:8788/v1/models?endpoint=${encodeURIComponent(endpoint)}`, {
      headers: { 'x-api-key': apiKey.key, 'user-agent': 'omp/18.8.4' },
    });
    assertEquals(response.status, 200);
    const body = await response.json() as { models: OmpModel[] };
    assertEquals(body.models.find(model => model.id === 'response-model')!.baseUrl, `${endpoint}/v1`);
    assertEquals(body.models.find(model => model.id === 'budget-model')!.baseUrl, endpoint);

    const named = await requestAppWithWarmModels(`/v1/models?provider=personal&endpoint=${encodeURIComponent(endpoint)}`, {
      headers: { 'x-api-key': apiKey.key, 'user-agent': 'pi/1.1.0 (linux; node/v22.19.0; x64)' },
    });
    assertEquals(named.status, 200);
    assertEquals((await named.json() as { models: { provider: string }[] }).models.map(model => model.provider), ['personal', 'personal']);

    const invalidProvider = await requestAppWithWarmModels('/v1/models?provider=UPPER', {
      headers: { 'x-api-key': apiKey.key, 'user-agent': 'omp/18.8.4' },
    });
    assertEquals(invalidProvider.status, 400);
    const invalid = await requestAppWithWarmModels('/v1/models?endpoint=ftp%3A%2F%2Fpublic.example', {
      headers: { 'x-api-key': apiKey.key, 'user-agent': 'omp/18.8.4' },
    });
    assertEquals(invalid.status, 400);
  });
});

test('/v1/models serves omp-tailored catalog to omp/* callers and preserves precedence for other callers', async () => {
  const { repo, apiKey } = await setupAppTest({ upstream: null });

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_omp_test',
    name: 'OMP Test Provider',
    sortOrder: 100,
    config: {
      baseUrl: 'https://omp-test.example.com',
      apiKey: 'sk-omp-test',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [
      {
        upstreamModelId: 'test-chat',
        publicModelId: 'test-chat',
        kind: 'generation',
        endpoints: { openaiChatCompletions: {} },
        limits: { max_context_window_tokens: 128_000, max_prompt_tokens: 100_000, max_output_tokens: 4_096 },
        generation: { modalities: { input: ['text', 'image'], output: ['text'] } },
      },
      {
        upstreamModelId: 'test-embed',
        publicModelId: 'test-embed',
        kind: 'embedding',
        endpoints: { openaiEmbeddings: {} },
        limits: { max_context_window_tokens: 8_192 },
      },
      {
        upstreamModelId: 'test-image',
        publicModelId: 'test-image',
        kind: 'generation',
        endpoints: { openaiImagesGenerations: {} },
      },
      {
        upstreamModelId: 'test-rerank',
        publicModelId: 'test-rerank',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: { protocol: 'cohere-v1' },
        limits: { max_context_window_tokens: 4_096 },
      },
    ],
  });

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'raw.githubusercontent.com') {
        return new Response(null, { status: 404 });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const ompResponse = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key, 'user-agent': 'omp/18.8.4' },
      });
      assertEquals(ompResponse.status, 200);
      const ompBody = await ompResponse.json() as { api: string; models: OmpModel[] };
      assertEquals(ompBody.api, 'floway:floway');
      assertEquals(ompBody.models.map(model => model.id), ['test-image', 'test-embed', 'test-chat']);
      // A prefix match is not an omp identity.
      const lookalike = await requestAppWithWarmModels('/v1/models', { headers: { 'x-api-key': apiKey.key, 'user-agent': 'floway-omp/1' } });
      const lookalikeBody = await lookalike.json() as { data: Array<{ id: string }> };
      assertEquals(lookalikeBody.data.map(model => model.id), ['test-rerank', 'test-image', 'test-embed', 'test-chat']);
    },
  );
});

test('the TypeSafe SDK user agent receives the { models } catalog its parsers require', async () => {
  const { repo, apiKey } = await setupAppTest({ upstream: null });

  await saveUpstreamForTest(repo.upstreams, buildMockUpstreamRecord({
    id: 'up_typesafe',
    name: 'Decision Provider',
    config: {
      baseUrl: 'https://decision.example.com',
      apiKey: 'sk-decision',
      endpoints: {},
      modelsFetch: { enabled: false },
    },
  }), {
    manualModels: [{
      upstreamModelId: 'jev-1.13',
      publicModelId: 'jev-1.13',
      kind: 'decision',
      endpoints: { decision: {} },
      decisionTarget: { protocol: 'typesafe-systemone' },
    }],
  });

  // The warm helper only runs under an installed fetch mock.
  await withMockedFetch(
    () => { throw new Error('a manual custom model needs no fetch'); },
    async () => {
      const response = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key, 'user-agent': 'typesafe-sdk/0.7.5' },
      });
      assertEquals(response.status, 200);
      const body = (await response.json()) as { models: Array<{ name: string; description: string; release_date: string }> };
      assertEquals(body.models.map(model => model.name), ['jev-1.13']);
      // All three fields are required by both SDKs; a model with no date keeps the
      // epoch sentinel rather than omitting the key.
      assertEquals(body.models[0].description, 'jev-1.13');
      assertEquals(body.models[0].release_date, '1970-01-01');
    },
  );
});

test('/azure-api.codex/models and /v1/models compress responses according to Accept-Encoding', async () => {
  const { apiKey } = await setupAppTest();

  await withMockedFetch(
    request => {
      const url = new URL(request.url);
      if (url.hostname === 'mock-upstream.example.com' && url.pathname === '/models') {
        return jsonResponse(mockModelsResponse([{ id: 'gpt-5.4', endpoints: { openaiResponses: {} } }]));
      }
      if (url.hostname === 'raw.githubusercontent.com') {
        return new Response('not found', { status: 404 });
      }
      throw new Error(`Unhandled fetch ${request.url}`);
    },
    async () => {
      const plain = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key },
      });
      assertEquals(plain.status, 200);
      assertEquals(plain.headers.get('content-encoding'), null);
      expect(plain.headers.get('vary')).toContain('Accept-Encoding');
      const plainBody = await plain.json();

      const gzipped = await requestAppWithWarmModels('/v1/models', {
        headers: { 'x-api-key': apiKey.key, 'accept-encoding': 'gzip' },
      });
      assertEquals(gzipped.status, 200);
      assertEquals(gzipped.headers.get('content-encoding'), 'gzip');
      expect(gzipped.headers.get('vary')).toContain('Accept-Encoding');
      const gzippedBytes = new Uint8Array(await gzipped.arrayBuffer());
      assertEquals(gzipped.headers.get('content-length'), String(gzippedBytes.byteLength));
      expect(JSON.parse(gunzipSync(gzippedBytes).toString('utf8'))).toEqual(plainBody);

      const previousEncoders = getHttpContentEncoders();
      initHttpContentEncoders(new Map([
        ['zstd', async bytes => new Uint8Array(zstdCompressSync(bytes))],
      ]));
      try {
        const codexZstd = await requestAppWithWarmModels('/azure-api.codex/models?client_version=0.177.4', {
          headers: {
            'x-api-key': apiKey.key,
            'user-agent': 'codex_cli_rs/0.177.4 (Linux; x86_64)',
            'accept-encoding': 'gzip, zstd',
          },
        });
        assertEquals(codexZstd.status, 200);
        assertEquals(codexZstd.headers.get('content-encoding'), 'zstd');
        expect(codexZstd.headers.get('vary')).toContain('Accept-Encoding');
        const zstdBytes = new Uint8Array(await codexZstd.arrayBuffer());
        assertEquals(codexZstd.headers.get('content-length'), String(zstdBytes.byteLength));
        const decoded = JSON.parse(zstdDecompressSync(zstdBytes).toString('utf8')) as { models: Array<{ slug: string }> };
        expect(decoded.models.some(model => model.slug === 'gpt-5.4')).toBe(true);
      } finally {
        initHttpContentEncoders(previousEncoders);
      }
    },
  );
});
