import { describe, expect, it } from 'vitest';

import {
  collectManagedStream,
  createTestHostScope,
  PIPELINE_CANARY_KEY,
  stripCanary,
  withCanaryExit,
  withCanaryResponse,
  withCanarySpace,
} from '../src/pipeline.ts';
import { asEntry, defineFacts, optional, required } from '@floway-dev/pipeline';
import type { ManagedStream } from '@floway-dev/pipeline';

describe('pipeline stage-contract test utilities', () => {
  it('detects dropped undeclared keys on single-call continuation handoffs via canary injection', async () => {
    interface Rq {
      value: number;
    }
    interface Rs {
      result: number;
      stream: ManagedStream<string, string>;
    }

    const baseSpace = defineFacts<Rq, Rs>();
    const canarySpace = withCanarySpace(baseSpace);

    const forwardingStage = baseSpace.defineStage({
      name: 'good-forward',
      through: {
        request: { needs: { value: required<number>() } },
        response: {
          needs: { result: required<number>() },
          provides: { result: required<number>() },
        },
      },
      execute: async (facts, scope) => {
        const back = await scope.next(facts);
        return { ...back, result: back.result + 1 };
      },
    });

    const buggyForwardingStage = baseSpace.defineStage({
      name: 'buggy-drop-canary',
      through: {
        request: { needs: { value: required<number>() } },
        response: {
          needs: { result: required<number>() },
          provides: { result: required<number>() },
        },
      },
      execute: async (facts, scope) => {
        const back = await scope.next(facts);
        return { result: back.result + 1 } as never;
      },
    });

    const inPlaceZeroHandleStage = baseSpace.defineStage({
      name: 'in-place-return',
      through: {
        request: { needs: { value: required<number>() } },
        response: { needs: { result: required<number>() } },
      },
      return: { provides: { result: required<number>() } },
      execute: async (facts, scope) => {
        await scope.next(facts);
        return { result: 999 };
      },
    });

    const stubEnding = canarySpace.defineStage({
      name: 'stub-ending',
      request: { needs: { value: required<number>() } },
      return: {
        provides: withCanaryExit({
          result: required<number>(),
          stream: optional<ManagedStream<string, string>>(),
        }),
      },
      execute: async ({ value }) => withCanaryResponse({ result: value * 2 }),
    });

    // 1. Valid continuation preserves canary and strips cleanly.
    {
      const entry = asEntry(canarySpace.compose('good', {
        entry: { value: required<number>() },
        exit: withCanaryExit({
          result: required<number>(),
          stream: optional<ManagedStream<string, string>>(),
        }),
        stages: [forwardingStage],
        ending: stubEnding,
      }));
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(entry, { value: 5 }, { services: {} });
      const output = await call;
      expect(typeof output[PIPELINE_CANARY_KEY]).toBe('string');
      expect(stripCanary(output)).toEqual({ result: 11 });
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 2. Buggy stage dropping undeclared remainder panics even when base response space had no extra keys.
    {
      const entry = asEntry(canarySpace.compose('buggy', {
        entry: { value: required<number>() },
        exit: withCanaryExit({
          result: required<number>(),
          stream: optional<ManagedStream<string, string>>(),
        }),
        stages: [buggyForwardingStage],
        ending: stubEnding,
      }));
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(entry, { value: 5 }, { services: {} });
      await expect(call).rejects.toThrow(`removed or changed undeclared "${PIPELINE_CANARY_KEY}"`);
      host.abort(call).discard();
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    // 3. Stage declaring return with 0 live child handles may still return in-place cleanly.
    {
      const entry = asEntry(canarySpace.compose('in-place', {
        entry: { value: required<number>() },
        exit: withCanaryExit({
          result: required<number>(),
          stream: optional<ManagedStream<string, string>>(),
        }),
        stages: [inPlaceZeroHandleStage],
        ending: stubEnding,
      }));
      const { host, errors, settle } = createTestHostScope();
      const call = host.run(entry, { value: 5 }, { services: {} });
      const output = await call;
      expect(PIPELINE_CANARY_KEY in output).toBe(false);
      expect(output).toEqual({ result: 999 });
      host.discard(call);
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }
  });

  it('collects managed streams for both success and terminal Err outcomes', async () => {
    interface Rq {
      fail: boolean;
    }
    interface Rs {
      stream: ManagedStream<number, string>;
    }
    const space = defineFacts<Rq, Rs>();
    const entry = asEntry(space.compose('stream-collect', {
      entry: { fail: required<boolean>() },
      exit: { stream: required<ManagedStream<number, string>>() },
      stages: [],
      ending: space.defineStage({
        name: 'emit',
        request: { needs: { fail: required<boolean>() } },
        return: { provides: { stream: required<ManagedStream<number, string>>() } },
        execute: async ({ fail }, scope) => ({
          stream: scope.createStream<number, string>(async function* () {
            yield { ok: true, value: 1 };
            yield { ok: true, value: 2 };
            if (fail) {
              yield { ok: false, error: 'boom' };
              return;
            }
            yield { ok: true, value: 3 };
          }),
        }),
      }),
    }));

    const { host, errors, settle } = createTestHostScope();

    const okCall = host.run(entry, { fail: false }, { services: {} });
    const okResult = await okCall;
    expect(await collectManagedStream(host, okResult.stream)).toEqual({
      ok: true,
      items: [1, 2, 3],
    });
    host.discard(okCall);

    const errCall = host.run(entry, { fail: true }, { services: {} });
    const errResult = await errCall;
    expect(await collectManagedStream(host, errResult.stream)).toEqual({
      ok: false,
      items: [1, 2],
      error: 'boom',
    });
    host.discard(errCall);

    host.close();
    await settle();
    expect(errors).toEqual([]);
  });

  it('accepts interface-typed response objects in withCanaryResponse and stripCanary', () => {
    interface StageResponse {
      readonly status: number;
      readonly label: string;
    }

    const response: StageResponse = { status: 200, label: 'ok' };
    const wrapped = withCanaryResponse(response, 'fixed-canary');
    expect(wrapped[PIPELINE_CANARY_KEY]).toBe('fixed-canary');
    expect(wrapped.status).toBe(200);
    expect(wrapped.label).toBe('ok');

    const stripped: StageResponse = stripCanary(wrapped);
    expect(stripped).toEqual({ status: 200, label: 'ok' });
    expect(PIPELINE_CANARY_KEY in stripped).toBe(false);
  });
});
