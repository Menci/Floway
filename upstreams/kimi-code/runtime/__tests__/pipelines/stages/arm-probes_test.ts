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
  err,
  ok,
  required,
  type Logger,
  type Result,
} from '@floway-dev/pipeline';
import { runPipeline } from '@floway-dev/test-utils';
import {
  toUpstreamSnapshot,
  upstreamSpace,
  type HttpTransportFailure,
  type OutboundHttpFramedResponse,
  type UpstreamRuntimeRepo,
} from '@floway-dev/upstream';
import { stubUpstreamServices, stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

describe('Kimi Code arm-probes stage', () => {
  test('kimiCodeArmProbesStage arms probes on framed 2xx/403/429, skips other statuses and transport/body errors, and rejects non-kimi-code snapshots', async () => {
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

    const composeArmProbes = (framed: Result<OutboundHttpFramedResponse, HttpTransportFailure>) =>
      compose({
        name: 'test:arm-probes',
        spaces: [upstreamSpace],
        request: { upstream: required },
        response: { 'outbound.http.framed': required },
        stages: [
          kimiCodeArmProbesStage,
          defineTerminal({
            name: 'test:emit-framed',
            response: {
              'outbound.http.framed': required<Result<OutboundHttpFramedResponse, HttpTransportFailure>>(),
            },
            execute: async () => ({ 'outbound.http.framed': framed }),
          }),
        ],
      });

    const runWithOutcome = async (
      framed: Result<OutboundHttpFramedResponse, HttpTransportFailure>,
      initialState: unknown = null,
    ): Promise<string[]> => {
      const probePaths: string[] = [];
      const fetcher: Fetcher = async url => {
        probePaths.push(new URL(url).pathname);
        return Response.json(url.endsWith('/usages') ? usage() : profile);
      };
      await runPipeline(
        composeArmProbes(framed),
        { upstream: toUpstreamSnapshot({ ...record(), version: 1 }) },
        stubUpstreamServices({
          http: { fetcher: () => fetcher },
          repo: makeRepo(initialState),
        }),
      );
      return probePaths.sort();
    };

    expect(await runWithOutcome(ok({ kind: 'ok', head: { status: 200, headers: [] }, body: { kind: 'none' } })))
      .toEqual(['/coding/v1/me', '/coding/v1/usages']);
    expect(await runWithOutcome(ok({ kind: 'error-body', head: { status: 403, headers: [] }, body: { kind: 'none' } }), recentState()))
      .toEqual(['/coding/v1/usages']);
    expect(await runWithOutcome(ok({ kind: 'error-body', head: { status: 429, headers: [] }, body: { kind: 'none' } }), recentState()))
      .toEqual(['/coding/v1/usages']);
    expect(await runWithOutcome(ok({ kind: 'error-body', head: { status: 400, headers: [] }, body: { kind: 'none' } })))
      .toEqual([]);
    expect(await runWithOutcome(ok({ kind: 'error-body', head: { status: 500, headers: [] }, body: { kind: 'none' } })))
      .toEqual([]);
    expect(await runWithOutcome(err({ kind: 'transport', error: new Error('boom') })))
      .toEqual([]);
    expect(await runWithOutcome(err({ kind: 'aborted' })))
      .toEqual([]);

    // Post-head body-read transport failure must NOT arm probes even when the
    // initial response head reported 200 or 429.
    expect(await runWithOutcome(ok({
      kind: 'body-error',
      head: { status: 200, headers: [] },
      error: { kind: 'transport', error: new Error('connection reset mid-body') },
    }))).toEqual([]);
    expect(await runWithOutcome(ok({
      kind: 'body-error',
      head: { status: 429, headers: [] },
      error: { kind: 'transport', error: new Error('connection reset mid-body') },
    }), recentState())).toEqual([]);

    await expect(runPipeline(
      composeArmProbes(ok({ kind: 'ok', head: { status: 200, headers: [] }, body: { kind: 'none' } })),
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
