import { describe, expect, it } from 'vitest';

import {
  runBranchStageContract,
  runPipeline,
  runStepStageContract,
} from '../src/pipeline.ts';
import { stubUpstreamServices, stubUpstreamSnapshot } from '../src/stubs.ts';
import {
  carryResources,
  compose,
  createStream,
  defineBranch,
  defineSpace,
  defineStep,
  defineTerminal,
  ok,
  required,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import type { OperationError } from '@floway-dev/upstream';

describe('Floway stage contract test helpers', () => {
  it('verifies stage continuation handoffs with the @floway-dev/test-utils canary utility even when open remainder is empty', async () => {
    const space = defineSpace<{ value: number }, { result: number }>();

    const goodStage = defineStep({
      name: 'good-handoff',
      request: { needs: { value: required<number>() } },
      response: { needs: { result: required<number>() }, provides: { result: required<number>() } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return { ...res, result: res.result * 2 };
      },
    });

    const buggyDroppingStage = defineStep({
      name: 'drops-open-set',
      request: { needs: { value: required<number>() } },
      response: { needs: { result: required<number>() }, provides: { result: required<number>() } },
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

    const branchStage = defineBranch({
      name: 'branch-canary',
      request: { value: required<number>() },
      to: { target: { response: { needs: { result: required<number>() } } } },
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
  });

  it('runs pipelines with UpstreamSnapshot version and explicit carryResources Stream results', async () => {
    const snapshot = stubUpstreamSnapshot({ id: 'up-test', version: 4 });
    expect(snapshot.version).toBe(4);
    const services = stubUpstreamServices();

    const observed: string[] = [];
    const space = defineSpace<
      { readonly label: string },
      { readonly response: Result<Stream<string, never>, OperationError> },
      typeof services
    >();

    const pipeline = compose({
      name: 'test:stream-result',
      spaces: [space],
      request: { label: required },
      response: { response: required },
      stages: [
        defineTerminal({
          name: 'test:produce-stream',
          request: { label: required<string>() },
          response: { response: required<Result<Stream<string, never>, OperationError>>() },
          execute: async (req, scope) => {
            const stream = createStream<Result<string, never>>(scope, () => (async function* () {
              yield ok(req.label);
            })());
            return {
              response: carryResources(ok(stream), stream),
            };
          },
        }),
      ],
    });

    const result = await runPipeline(pipeline, { label: 'hello' }, services, {
      onResponse: async (res, host) => {
        expect(res.response.ok).toBe(true);
        if (!res.response.ok) return;
        for await (const item of host.open(res.response.value)) {
          if (item.ok) observed.push(item.value);
        }
      },
    });

    expect(observed).toEqual(['hello']);
    expect(result.background.every(item => item.status === 'fulfilled')).toBe(true);
  });
});
