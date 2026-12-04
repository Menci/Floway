import { describe, expect, it } from 'vitest';

import { defineFacts, required } from '../src/index.ts';
import {
  runIntoStageContract,
  runTerminalStageContract,
  runThroughStageContract,
} from '@floway-dev/test-utils';

describe('Floway stage contract test helpers', () => {
  it('verifies stage continuation handoffs with the @floway-dev/test-utils canary utility even when open remainder is empty', async () => {
    const space = defineFacts<{ value: number }, { answer: number }>();

    const goodStage = space.defineStage({
      name: 'good-handoff',
      through: {
        request: { needs: { value: required } },
        response: { needs: { answer: required }, provides: { answer: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        return { ...res, answer: res.answer * 2 };
      },
    });

    const buggyDroppingStage = space.defineStage({
      name: 'drops-open-set',
      through: {
        request: { needs: { value: required } },
        response: { needs: { answer: required }, provides: { answer: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        return { answer: res.answer * 2 };
      },
    });

    const good = await runThroughStageContract({
      space,
      stage: goodStage,
      entry: { value: required },
      exit: { answer: required },
      childNeeds: { value: required },
      childReturns: { answer: required },
      facts: { value: 21 },
      services: {},
      next: async req => ({ answer: req.value }),
    });
    expect(good.answer).toEqual({ answer: 42 });

    await expect(runThroughStageContract({
      space,
      stage: buggyDroppingStage,
      entry: { value: required },
      exit: { answer: required },
      childNeeds: { value: required },
      childReturns: { answer: required },
      facts: { value: 21 },
      services: {},
      next: async req => ({ answer: req.value }),
    })).rejects.toThrow(/Non-consumed key "__floway_stage_contract_canary__" was dropped/);

    const intoStage = space.defineStage({
      name: 'into-canary',
      request: { needs: { value: required } },
      into: { branch: { response: { needs: { answer: required } } } },
      execute: async (facts, scope) => await scope.into.branch(facts),
    });
    const intoRes = await runIntoStageContract({
      space,
      stage: intoStage,
      entry: { value: required },
      exit: { answer: required },
      facts: { value: 9 },
      services: {},
      targets: {
        branch: {
          entry: { value: required },
          exit: { answer: required },
          execute: async req => ({ answer: (req.value as number) + 1 }),
        },
      },
    });
    expect(intoRes.answer).toEqual({ answer: 10 });

    const termStage = space.defineStage({
      name: 'term-canary',
      request: { needs: { value: required } },
      return: { answer: required },
      execute: async facts => ({ answer: facts.value + 5 }),
    });
    const termRes = await runTerminalStageContract({
      space,
      stage: termStage,
      entry: { value: required },
      exit: { answer: required },
      facts: { value: 10 },
      services: {},
    });
    expect(termRes.answer).toEqual({ answer: 15 });
  });
});
