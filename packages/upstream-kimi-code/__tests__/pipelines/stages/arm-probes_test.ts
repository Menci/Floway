import { describe, expect, test } from 'vitest';

import {
  detachKimiCodeProbes,
  kimiCodeArmProbesStage,
} from '../../../src/pipelines/stages/arm-probes.ts';
import { config as fixtureConfig, profile, recentState, record, usage } from '../../fixtures.ts';
import type { Fetcher } from '@floway-dev/http';
import { compose, defineTerminal, required, type Logger } from '@floway-dev/pipeline';
import {
  runPipeline,
  stubUpstreamServices,
  stubUpstreamSnapshot,
} from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  rawErrorResponse,
  toUpstreamSnapshot,
  transportErrorResponse,
  upstreamSpace,
  type ProtocolOperationResult,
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

    const composeArmProbes = (response: ProtocolOperationResult<'anthropicMessagesCountTokens'>) =>
      compose({
        name: 'test:arm-probes',
        spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
        request: { upstream: required },
        response: { response: required },
        stages: [
          kimiCodeArmProbesStage,
          defineTerminal({
            name: 'test:emit-response',
            response: { response: required<ProtocolOperationResult<'anthropicMessagesCountTokens'>>() },
            execute: async () => ({ response }),
          }),
        ],
      });

    const runWithStatus = async (status: number | 'transport'): Promise<string[]> => {
      const probePaths: string[] = [];
      const fetcher: Fetcher = async url => {
        probePaths.push(new URL(url).pathname);
        return Response.json(url.endsWith('/usages') ? usage() : profile);
      };
      const pipeline = composeArmProbes(
        status === 'transport'
          ? transportErrorResponse(new Error('boom')).response
          : status >= 200 && status < 300
            ? operationOk({ status, headers: [] }, { input_tokens: 1 })
            : rawErrorResponse({ status, headers: [] }, { kind: 'none' }).response,
      );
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

    await expect(runPipeline(
      composeArmProbes(operationOk({ status: 200, headers: [] }, { input_tokens: 1 })),
      { upstream: stubUpstreamSnapshot({ kind: 'custom', config: {} }) },
      stubUpstreamServices(),
    )).rejects.toThrow('Expected kimi-code upstream record, got custom');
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
