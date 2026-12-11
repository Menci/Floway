import { describe, expect, test } from 'vitest';

import { ollamaArmProbesStage } from '../../../src/pipelines/stages/arm-probes.ts';
import { CREDIT_BALANCE, USAGE_TOTALS } from '../../usage-fixture.ts';
import { HttpTransportError } from '@floway-dev/http';
import { compose, defineTerminal, required } from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  rawErrorResponse,
  transportErrorResponse,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamRecord,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

const cloudUpstream = (overrides: { id?: string; config?: Record<string, unknown> } = {}) =>
  stubUpstreamSnapshot({
    id: overrides.id ?? 'up_ollama_arm_probes',
    kind: 'ollama',
    version: 1,
    config: overrides.config ?? { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true },
  });

const probeRepo = (id = 'up_ollama_arm_probes'): UpstreamRuntimeRepo => {
  let state: unknown = null;
  const record: UpstreamRecord & { readonly version: number } = {
    id,
    kind: 'ollama',
    version: 1,
    name: 'Ollama Cloud',
    enabled: true,
    usageRefreshIntervalMinutes: 0,
    sortOrder: 0,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
    config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test', cloudUsage: true },
    state: null,
    flagOverrides: {},
    disabledPublicModelIds: [],
    proxyFallbackList: [],
    modelPrefix: null,
    hue: 210,
  };
  return {
    recordUpstreamMetric: async () => {},
    upstreams: {
      getById: async () => ({ ...record, state }),
      saveState: async (_id, mutate) => {
        state = mutate(state, 1);
      },
    },
  };
};

const composeArmProbes = (response: ProtocolOperationResult<'openaiEmbeddings'>) =>
  compose({
    name: 'test:ollama-arm-probes',
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: { upstream: required },
    response: { response: required },
    stages: [
      ollamaArmProbesStage,
      defineTerminal({
        name: 'test:emit-response',
        response: { response: required<ProtocolOperationResult<'openaiEmbeddings'>>() },
        execute: async () => ({ response }),
      }),
    ],
  });

const statusResponse = (status: number): ProtocolOperationResult<'openaiEmbeddings'> =>
  status >= 200 && status < 300
    ? operationOk({ status, headers: [] }, { object: 'list', data: [], model: 'm' })
    : rawErrorResponse({ status, headers: [] }, { kind: 'none' }).response;

describe('ollamaArmProbesStage', () => {
  test.each([200, 429])('arms detached usage and account probes on HTTP %i when cloud usage is enabled', async status => {
    expect(ollamaArmProbesStage.name).toBe('ollama:arm-probes');
    const seenPaths: string[] = [];

    const run = await runPipeline(
      composeArmProbes(statusResponse(status)),
      { upstream: cloudUpstream({ id: `up_ollama_arm_${status}` }) },
      stubUpstreamServices({
        repo: probeRepo(`up_ollama_arm_${status}`),
        http: {
          fetcher: () => async url => {
            const path = new URL(url).pathname;
            seenPaths.push(path);
            if (path === '/api/usage') return Response.json(USAGE_TOTALS);
            if (path === '/api/balance') return Response.json(CREDIT_BALANCE);
            return Response.json({ Plan: 'pro', Name: 'op', Email: 'op@example.com' });
          },
        },
      }),
    );

    expect(run.background).toHaveLength(1);
    expect(run.background[0]!.status).toBe('fulfilled');
    expect(seenPaths.sort()).toEqual(['/api/balance', '/api/me', '/api/usage']);
  });

  test('skips detached probes on non-429 errors, transport failures, disabled cloud usage, and empty upstream id', async () => {
    const runProbeCheck = async (
      upstream: ReturnType<typeof cloudUpstream>,
      response: ProtocolOperationResult<'openaiEmbeddings'>,
    ) =>
      await runPipeline(
        composeArmProbes(response),
        { upstream },
        stubUpstreamServices({ repo: probeRepo() }),
      );

    expect((await runProbeCheck(cloudUpstream(), statusResponse(400))).background).toHaveLength(0);
    expect((await runProbeCheck(cloudUpstream(), statusResponse(500))).background).toHaveLength(0);
    expect((await runProbeCheck(
      cloudUpstream(),
      transportErrorResponse(new HttpTransportError(new Error('dial reset'))).response,
    )).background).toHaveLength(0);
    expect((await runProbeCheck(
      cloudUpstream({ config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_test' } }),
      statusResponse(200),
    )).background).toHaveLength(0);
    expect((await runProbeCheck(
      cloudUpstream({ id: '' }),
      statusResponse(200),
    )).background).toHaveLength(0);
  });

  test('rejects non-ollama upstream snapshots', async () => {
    await expect(runPipeline(
      composeArmProbes(statusResponse(200)),
      { upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }) },
      stubUpstreamServices(),
    )).rejects.toThrow('Expected ollama upstream record, got custom');
  });
});
