import { expect, test } from 'vitest';

import { getCompiledHttpRoute, getCompiledSubRequest } from '../../../../src/pipelines/compiled.ts';
import {
  createTestPipelineEnv,
  makeTestUpstreamModel,
  rawHttpBodyFromInboundBody,
  withUpstreamHandlers,
} from '../../common/test-fixtures.ts';
import { MODEL_CATALOG_REVISION } from '@floway-dev/gateway-catalog';
import { buildMockUpstreamRecord } from '@floway-dev/gateway-runtime/testing';
import { DEFAULT_WEB_SEARCH_CONFIG } from '@floway-dev/gateway-web-search/testing';
import { createHostScope } from '@floway-dev/pipeline';
import { operationOk } from '@floway-dev/upstream';

test('Alpha exposes dial timing only to sub-requests and never bills model usage', async () => {
  const { repo, services } = createTestPipelineEnv();
  const upstream = buildMockUpstreamRecord();
  const model = makeTestUpstreamModel({ endpoints: { openaiResponses: {} } });
  await repo.upstreams.insertAtEnd({
    upstream,
    modelsWrite: {
      models: [{ source: 'manual', model }],
      cacheAction: { kind: 'set-fresh', revision: MODEL_CATALOG_REVISION, fetchedAt: Date.now() },
    },
  });
  await repo.webSearchConfig.save({
    ...DEFAULT_WEB_SEARCH_CONFIG,
    passthroughOpenAiSearch: { enabled: true, upstreamId: upstream.id, model: model.id },
  });

  const metadata = ['x-codex-turn-metadata', '{"turn":1}'] as const;
  const headers = [metadata, ['x-unrelated-header', 'ignored']] as const;
  const commands = { search_query: [{ q: 'Floway' }] };
  const dialStartedAt = performance.now();
  const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
  try {
    await withUpstreamHandlers({
      custom: {
        alphaSearch: async req => {
          expect(req['inbound.http.headers']).toEqual([metadata]);
          expect(req.payload).toEqual({ id: expect.any(String), commands });
          return {
            ...(req.payload.id === 'no-timing' ? {} : { 'outbound.dialStartedAt': dialStartedAt }),
            response: operationOk({
              status: 200,
              headers: [['content-type', 'application/json'], ['x-codex-trace', 'alpha'], ['content-encoding', 'gzip'], ['set-cookie', 'private']],
            }, { kind: 'json', value: { output: 'result' } }),
          };
        },
      },
    }, async () => {
      const alphaSubRequest = getCompiledSubRequest('alphaSearch');
      const alphaHttpRoute = getCompiledHttpRoute('alphaSearch');
      for (const id of ['timed', 'no-timing']) {
        const call = host.run(alphaSubRequest, {
          'inbound.http.headers': headers, payload: { id, model: 'caller-model', commands },
        }, services.subRequestServices());
        try {
          const result = await call;
          expect(result.response.ok).toBe(true);
          expect(result['outbound.dialStartedAt']).toBe(id === 'timed' ? dialStartedAt : undefined);
        } finally {
          host.cancel(call);
        }
      }

      const call = host.run(alphaHttpRoute.entry, {
        'inbound.http.url': 'http://localhost/alpha/search',
        'inbound.http.method': 'POST',
        'inbound.http.headers': [...headers, ['content-type', 'application/json']],
        'inbound.http.raw': rawHttpBodyFromInboundBody(host, {
          kind: 'json',
          value: { id: 'http', model: 'caller-model', commands },
        }),
      }, services);
      try {
        const result = await call;
        expect(result).not.toHaveProperty(['outbound.dialStartedAt']);
        const { head } = result['inbound.http.response'];
        expect(head.status).toBe(200);
        expect(head.headers).toContainEqual(['x-codex-trace', 'alpha']);
        const names = head.headers.map(([name]) => name);
        expect(names).not.toContain('set-cookie');
        expect(names).not.toContain('content-encoding');
      } finally {
        host.cancel(call);
      }
    });
    await host.drainBackground();
    expect(await repo.usage.listAll()).toEqual([]);
    expect(await repo.performance.listAll()).toEqual([]);
  } finally {
    host.close();
  }
});
