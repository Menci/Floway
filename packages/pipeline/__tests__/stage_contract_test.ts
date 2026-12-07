import { describe, expect, it } from 'vitest';

import { defineSpace, required } from '../src/index.ts';
import {
  runBranchStageContract,
  runStepStageContract,
  runTerminalStageContract,
} from '@floway-dev/test-utils';

describe('Floway stage contract test helpers', () => {
  it('verifies stage continuation handoffs with the @floway-dev/test-utils canary utility even when open remainder is empty', async () => {
    const space = defineSpace<{ value: number }, { answer: number }>();

    const goodStage = space.stage.step({
      name: 'good-handoff',
      request: { needs: { value: required } },
      response: { needs: { answer: required }, provides: { answer: required } },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        return { ...res, answer: res.answer * 2 };
      },
    });

    const buggyDroppingStage = space.stage.step({
      name: 'drops-open-set',
      request: { needs: { value: required } },
      response: { needs: { answer: required }, provides: { answer: required } },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        return { answer: res.answer * 2 } as unknown as typeof res;
      },
    });

    const good = await runStepStageContract({
      space,
      stage: goodStage,
      requestSpec: { value: required },
      responseSpec: { answer: required },
      childRequestSpec: { value: required },
      childResponseSpec: { answer: required },
      request: { value: 21 },
      services: {},
      next: async req => ({ answer: req.value }),
    });
    expect(good.answer).toEqual({ answer: 42 });

    await expect(runStepStageContract({
      space,
      stage: buggyDroppingStage,
      requestSpec: { value: required },
      responseSpec: { answer: required },
      childRequestSpec: { value: required },
      childResponseSpec: { answer: required },
      request: { value: 21 },
      services: {},
      next: async req => ({ answer: req.value }),
    })).rejects.toThrow(/Non-consumed key "__floway_stage_contract_canary__" was dropped/);

    const branchStage = space.stage.branch({
      name: 'branch-canary',
      request: { value: required },
      to: { target: { response: { needs: { answer: required } } } },
      execute: async (facts, scope) => await scope.to.target(facts),
    });
    const branchRes = await runBranchStageContract({
      space,
      stage: branchStage,
      requestSpec: { value: required },
      responseSpec: { answer: required },
      request: { value: 9 },
      services: {},
      targets: {
        target: {
          requestSpec: { value: required },
          responseSpec: { answer: required },
          execute: async req => ({ answer: (req.value as number) + 1 }),
        },
      },
    });
    expect(branchRes.answer).toEqual({ answer: 10 });

    const terminalStage = space.stage.terminal({
      name: 'terminal-canary',
      request: { value: required },
      response: { answer: required },
      execute: async facts => ({ answer: facts.value + 5 }),
    });
    const terminalRes = await runTerminalStageContract({
      space,
      stage: terminalStage,
      requestSpec: { value: required },
      responseSpec: { answer: required },
      request: { value: 10 },
      services: {},
    });
    expect(terminalRes.answer).toEqual({ answer: 15 });
  });
});
