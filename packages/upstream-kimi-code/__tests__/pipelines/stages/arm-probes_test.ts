import { describe, expect, test } from 'vitest';

import {
  detachKimiCodeProbes,
  kimiCodeArmProbesStage,
} from '../../../src/pipelines/stages/arm-probes.ts';
import { config as fixtureConfig, profile, recentState, record, usage } from '../../fixtures.ts';
import type { Fetcher } from '@floway-dev/http';
import { defineTerminal, err, ok, required, type Logger, type Result } from '@floway-dev/pipeline';
import {
  runPipeline,
  runStepStageContract,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamOpSpaces,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';

describe('Kimi Code arm-probes stage', () => {
  test('kimiCodeArmProbesStage arms probes on 2xx/403/429, skips other statuses and transport errors, and rejects non-kimi-code snapshots', async () => {
    expect(kimiCodeArmProbesStage.name).toBe('kimi-code:arm-probes');

    const makeRepo = (initial: unknown, version = 1): UpstreamRuntimeRepo => {
      let state = initial;
      return {
        recordUpstreamMetric: async () => {},
        upstreams: {
          getById: async () => ({ ...record({ state }), version }),
          saveState: async (_id, update) => { state = update(state, version); },
        },
      };
    };

    const runWithStatus = async (status: number | 'transport'): Promise<string[]> => {
      const probePaths: string[] = [];
      const fetcher: Fetcher = async url => {
        probePaths.push(new URL(url).pathname);
        return Response.json(url.endsWith('/usages') ? usage() : profile);
      };
      const pipeline = upstreamOpSpaces.openaiChatCompletions.compose('test:arm-probes', {
        request: { upstream: required },
        response: { 'outbound.http.head': required },
        stages: [
          kimiCodeArmProbesStage,
          defineTerminal({
            name: 'test:emit-head',
            response: { 'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>() },
            execute: async () => ({
              'outbound.http.head': status === 'transport'
                ? err({ kind: 'transport' as const, error: new Error('boom') })
                : ok({ status, headers: [] }),
            }),
          }),
        ],
      });
      await runPipeline(
        pipeline,
        { upstream: toUpstreamSnapshot({ ...record(), version: 1 }) },
        stubUpstreamServices({
          http: { fetcher: () => fetcher },
          repo: makeRepo(status === 403 || status === 429 ? recentState() : null),
        }),
      );
      return probePaths.sort();
    };

    expect(await runWithStatus(200)).toEqual(['/coding/v1/me', '/coding/v1/usages']);
    expect(await runWithStatus(403)).toEqual(['/coding/v1/usages']);
    expect(await runWithStatus(429)).toEqual(['/coding/v1/usages']);
    expect(await runWithStatus(400)).toEqual([]);
    expect(await runWithStatus(500)).toEqual([]);
    expect(await runWithStatus('transport')).toEqual([]);

    await expect(runStepStageContract({
      space: upstreamOpSpaces.openaiChatCompletions,
      stage: kimiCodeArmProbesStage,
      requestSpec: { upstream: required },
      responseSpec: { 'outbound.http.head': required },
      childRequestSpec: { upstream: required },
      childResponseSpec: { 'outbound.http.head': required },
      request: {
        upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }),
      },
      services: stubUpstreamServices(),
      next: async () => ({
        'outbound.http.head': ok({ status: 200, headers: [] }),
      }),
    })).rejects.toThrow('Expected kimi-code upstream snapshot, got custom');
  });

  test('detachKimiCodeProbes enforces debounce, forced usage refresh, capture isolation, and version fencing', async () => {
    const noopLogger: Logger = {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    };
    const makeRepo = (initial: unknown, version = 1): UpstreamRuntimeRepo => {
      let state = initial;
      return {
        recordUpstreamMetric: async () => {},
        upstreams: {
          getById: async () => ({ ...record({ state }), version }),
          saveState: async (_id, update) => { state = update(state, version); },
        },
      };
    };

    const calls: string[] = [];
    let captureCalls = 0;
    const fetcher: Fetcher = async url => {
      calls.push(url);
      return Response.json(url.endsWith('/usages') ? usage() : profile);
    };

    const runDetached = async (repo: UpstreamRuntimeRepo, forceUsage: boolean, version = 1): Promise<void> => {
      const tasks: Promise<unknown>[] = [];
      const services = stubUpstreamServices({
        http: {
          fetcher: () => fetcher,
          capture: () => {
            captureCalls++;
            return {
              recordResponse: () => {},
              recordChunk: () => {},
              finish: () => {},
              cancel: () => {},
              fail: () => {},
            };
          },
        },
        repo,
      });
      detachKimiCodeProbes(
        toUpstreamSnapshot({ ...record(), version }),
        fixtureConfig,
        { detach: worker => { tasks.push(Promise.resolve().then(() => worker(services, noopLogger))); } },
        forceUsage,
      );
      await Promise.all(tasks);
    };

    await runDetached(makeRepo(recentState()), false);
    expect(calls).toHaveLength(0);

    await runDetached(makeRepo(recentState()), true);
    expect(calls.map(url => new URL(url).pathname)).toEqual(['/coding/v1/usages']);

    calls.length = 0;
    await runDetached(makeRepo(null), false);
    expect(calls.map(url => new URL(url).pathname).sort()).toEqual(['/coding/v1/me', '/coding/v1/usages']);
    expect(captureCalls).toBe(0);

    // Stale snapshot version exits before issuing probe calls.
    calls.length = 0;
    await runDetached(makeRepo(null, 2), true, 1);
    expect(calls).toHaveLength(0);
  });
});
