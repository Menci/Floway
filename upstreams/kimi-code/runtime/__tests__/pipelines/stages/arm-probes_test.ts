import { describe, expect, test } from 'vitest';

import {
  detachKimiCodeProbes,
  kimiCodeArmProbesStage,
} from '../../../src/pipelines/stages/arm-probes.ts';
import { config as fixtureConfig, profile, recentState, record, usage } from '../../fixtures.ts';
import type { Fetcher } from '@floway-dev/http';
import {
  compose,
  defineTerminal,
  required,
  type Logger,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  abortedError,
  operationOk,
  protocolOpSpaces,
  rawError,
  toUpstreamSnapshot,
  transportError,
  upstreamSpace,
  type ProtocolOperationResult,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('Kimi Code arm-probes stage', () => {
  test('kimiCodeArmProbesStage arms probes on 2xx/403/429, skips other statuses and transport failures, and rejects non-kimi-code snapshots', async () => {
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

    type EmbeddingsOperationResult = ProtocolOperationResult<'openaiEmbeddings'>;
    const emptyEmbeddings = { object: 'list' as const, data: [], model: 'm', usage: { prompt_tokens: 0, total_tokens: 0 } };

    const composeArmProbes = (response: EmbeddingsOperationResult) =>
      compose({
        name: 'test:arm-probes',
        spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
        request: { upstream: required },
        response: { response: required },
        stages: [
          kimiCodeArmProbesStage,
          defineTerminal({
            name: 'test:emit-response',
            response: {
              response: required<EmbeddingsOperationResult>(),
            },
            execute: async () => ({ response }),
          }),
        ],
      });

    const runWithOutcome = async (
      response: EmbeddingsOperationResult,
      initialState: unknown = null,
    ): Promise<string[]> => {
      const probePaths: string[] = [];
      const fetcher: Fetcher = async url => {
        probePaths.push(new URL(url).pathname);
        return Response.json(url.endsWith('/usages') ? usage() : profile);
      };
      await runPipeline(
        composeArmProbes(response),
        { upstream: toUpstreamSnapshot({ ...record(), version: 1 }) },
        stubUpstreamServices({
          http: { fetcher: () => fetcher },
          repo: makeRepo(initialState),
        }),
      );
      return probePaths.sort();
    };

    expect(await runWithOutcome(operationOk({ status: 200, headers: [] }, emptyEmbeddings)))
      .toEqual(['/coding/v1/me', '/coding/v1/usages']);
    expect(await runWithOutcome(rawError({ status: 403, headers: [] }, { kind: 'none' }), recentState()))
      .toEqual(['/coding/v1/usages']);
    expect(await runWithOutcome(rawError({ status: 429, headers: [] }, { kind: 'none' }), recentState()))
      .toEqual(['/coding/v1/usages']);
    expect(await runWithOutcome(rawError({ status: 400, headers: [] }, { kind: 'none' })))
      .toEqual([]);
    expect(await runWithOutcome(rawError({ status: 500, headers: [] }, { kind: 'none' })))
      .toEqual([]);
    expect(await runWithOutcome(transportError(new Error('boom'))))
      .toEqual([]);
    expect(await runWithOutcome(abortedError()))
      .toEqual([]);

    // Post-head transport failures must NOT arm probes even when the response
    // head reported 200 or 429.
    expect(await runWithOutcome(transportError(new Error('connection reset mid-body'), { status: 200, headers: [] })))
      .toEqual([]);
    expect(await runWithOutcome(transportError(new Error('connection reset mid-body'), { status: 429, headers: [] }), recentState()))
      .toEqual([]);

    await expect(runPipeline(
      composeArmProbes(operationOk({ status: 200, headers: [] }, emptyEmbeddings)),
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
      const noopDetachedScope = {
        open: () => { throw new Error('unused'); },
        discard: () => {},
        cancel: () => {},
      };
      detachKimiCodeProbes(
        toUpstreamSnapshot({ ...record(), version }),
        fixtureConfig,
        { detach: worker => { tasks.push(Promise.resolve().then(() => worker(services, noopLogger, noopDetachedScope))); } },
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
