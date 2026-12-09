import { describe, expect, it } from 'vitest';

import {
  runBranchStageContract,
  runPipeline,
  runStepStageContract,
  runTerminalStageContract,
} from '../src/pipeline.ts';
import { stubUpstreamServices, stubUpstreamSnapshot } from '../src/stubs.ts';
import { createStream, defineSpace, ok, required, type Result, type Stream } from '@floway-dev/pipeline';
import { upstreamOk, type UpstreamError, type UpstreamOk } from '@floway-dev/upstream';

describe('Floway stage contract test helpers', () => {
  it('verifies stage continuation handoffs with the @floway-dev/test-utils canary utility even when open remainder is empty', async () => {
    const space = defineSpace<{ value: number }, { result: number }>();

    const goodStage = space.stage.step({
      name: 'good-handoff',
      request: { needs: { value: required } },
      response: { needs: { result: required }, provides: { result: required } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return { ...res, result: res.result * 2 };
      },
    });

    const buggyDroppingStage = space.stage.step({
      name: 'drops-open-set',
      request: { needs: { value: required } },
      response: { needs: { result: required }, provides: { result: required } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return { result: res.result * 2 } as unknown as typeof res;
      },
    });

    const good = await runStepStageContract({
      space,
      stage: goodStage,
      requestSpec: { value: required },
      responseSpec: { result: required },
      childRequestSpec: { value: required },
      childResponseSpec: { result: required },
      request: { value: 21 },
      services: {},
      next: async req => ({ result: req.value }),
    });
    expect(good.response).toEqual({ result: 42 });

    await expect(runStepStageContract({
      space,
      stage: buggyDroppingStage,
      requestSpec: { value: required },
      responseSpec: { result: required },
      childRequestSpec: { value: required },
      childResponseSpec: { result: required },
      request: { value: 21 },
      services: {},
      next: async req => ({ result: req.value }),
    })).rejects.toThrow(/Non-consumed key "__floway_stage_contract_canary__" was dropped/);

    const branchStage = space.stage.branch({
      name: 'branch-canary',
      request: { value: required },
      to: { target: { response: { needs: { result: required } } } },
      execute: async (req, scope) => await scope.to.target(req),
    });
    const branchRes = await runBranchStageContract({
      space,
      stage: branchStage,
      requestSpec: { value: required },
      responseSpec: { result: required },
      request: { value: 9 },
      services: {},
      targets: {
        target: {
          requestSpec: { value: required },
          responseSpec: { result: required },
          execute: async req => ({ result: (req.value as number) + 1 }),
        },
      },
    });
    expect(branchRes.response).toEqual({ result: 10 });

    const terminalStage = space.stage.terminal({
      name: 'terminal-canary',
      request: { value: required },
      response: { result: required },
      execute: async req => ({ result: req.value + 5 }),
    });
    const terminalRes = await runTerminalStageContract({
      space,
      stage: terminalStage,
      requestSpec: { value: required },
      responseSpec: { result: required },
      request: { value: 10 },
      services: {},
    });
    expect(terminalRes.response).toEqual({ result: 15 });
  });

  it('runs pipelines with UpstreamSnapshot version, UpstreamOk streams, and StreamScope.disposeSignal', async () => {
    const snapshot = stubUpstreamSnapshot({ id: 'up-test', version: 4 });
    expect(snapshot.version).toBe(4);
    const services = stubUpstreamServices();

    let disposedSynchronously = false;
    const space = defineSpace<
      { readonly label: string },
      { readonly response: Result<UpstreamOk<Stream<string, never>>, UpstreamError> },
      typeof services
    >();

    const pipeline = space.compose('test:upstream-ok-stream', {
      request: { label: required },
      response: { response: required },
      stages: [
        space.stage.terminal({
          name: 'test:produce-stream',
          request: { label: required },
          response: { response: required },
          execute: async (req, scope) => {
            const stream = createStream<Result<string, never>>(scope, producer => {
              producer.disposeSignal.addEventListener('abort', () => {
                disposedSynchronously = true;
              }, { once: true });
              return (async function* () {
                yield ok(req.label);
              })();
            });
            return {
              response: upstreamOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const result = await runPipeline(pipeline, { label: 'hello' }, services, {
      onResponse: (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        host.discard(res.response.value.value);
        expect(disposedSynchronously).toBe(true);
      },
    });

    expect(disposedSynchronously).toBe(true);
    expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  });
});
