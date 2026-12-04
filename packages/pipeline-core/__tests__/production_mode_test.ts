import { describe, expect, it } from 'vitest';

import { asEntry, createHostScope, defineFacts, ok, required } from '../src/index.ts';
import type { Deferred, ManagedStream } from '../src/index.ts';

describe('Floway pipeline production mode (strict === false)', () => {
  it('disables deep-freeze and runtime contract checks, short-circuits zero-handle discovery, preserves cross-space extractors, and retains custody and leak checks', async () => {
    let extractorCalls = 0;

    interface ProdRq {
      readonly nested: { count: number };
      readonly candidate?: string;
    }
    interface ProdRs {
      readonly outcome: { readonly stream?: ManagedStream<{ n: number }, never>; readonly value?: { x: number } };
      readonly future: unknown;
    }

    const space = defineFacts<ProdRq, ProdRs>({
      response: {
        outcome: v => {
          extractorCalls += 1;
          return v.stream ?? null;
        },
      },
    });

    // 1. Zero-handle pass-through short-circuits handle discovery completely (0 extractor calls) and leaves values unfrozen.
    const passStage = space.defineStage({
      name: 'pass',
      through: {
        request: { needs: { nested: required } },
        response: { needs: { outcome: required } },
      },
      execute: async (facts, scope) => {
        expect(Object.isFrozen(facts)).toBe(false);
        expect(Object.isFrozen(facts.nested)).toBe(false);
        return await scope.next(facts);
      },
    });

    const scalarEnd = space.defineStage({
      name: 'scalar-end',
      request: { needs: { nested: required } },
      return: { outcome: required },
      execute: async facts => ({ outcome: { value: { x: facts.nested.count } } }),
    });

    const scalarEntry = asEntry(space.compose({
      entry: { nested: required },
      exit: { outcome: required },
      stages: [passStage],
      ending: scalarEnd,
    }));

    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      strict: false,
    });

    // Runtime entry check is skipped in non-strict mode (extra undeclared key does not throw).
    const inputFacts = { nested: { count: 7 }, extraRuntimeKey: 'allowed-when-unchecked' } as { nested: { count: number } };
    const call1 = host.run(scalarEntry, inputFacts, { services: {} });
    const res1 = await call1;
    expect(Object.isFrozen(res1)).toBe(false);
    expect(Object.isFrozen(res1.outcome)).toBe(false);
    expect(Object.isFrozen(res1.outcome.value)).toBe(false);
    expect(extractorCalls).toBe(0);
    host.abort(call1).discard();

    // 2. When handles ARE owned, production discovery uses HandleExtractors, leaves frames/deferreds unfrozen, and enforces custody + leaks.
    let drainedStream = false;
    const handleSpace = defineFacts<
      { leak: boolean },
      { outcome: { stream: ManagedStream<{ n: number }, never> }; d: Deferred<{ z: number }> }
    >({
      response: {
        outcome: v => {
          extractorCalls += 1;
          return v.stream;
        },
      },
    });

    const handleEnd = handleSpace.defineStage({
      name: 'handle-end',
      request: { needs: { leak: required } },
      return: { outcome: required, d: required },
      execute: async (facts, scope) => {
        const s = scope.createStream(async function* () {
          try {
            yield ok({ n: 1 });
          } finally {
            drainedStream = true;
          }
        });
        if (facts.leak) {
          scope.createStream(async function* () { yield ok({ n: 2 }); });
        }
        const d = scope.createDeferred(async () => ({ z: 9 }));
        return { outcome: { stream: s }, d };
      },
    });

    const handleEntry = asEntry(handleSpace.compose({
      entry: { leak: required },
      exit: { outcome: required, d: required },
      ending: handleEnd,
    }));

    const bg: Promise<unknown>[] = [];
    const prodHost = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      strict: false,
    });

    const call2 = prodHost.run(handleEntry, { leak: false }, { services: {} });
    const res2 = await call2;
    expect(extractorCalls).toBeGreaterThan(0);

    const frame = await prodHost.read(res2.outcome.stream).next();
    expect(frame.done).toBe(false);
    if (!frame.done && frame.value.ok) {
      expect(Object.isFrozen(frame.value)).toBe(false);
      expect(Object.isFrozen(frame.value.value)).toBe(false);
    }

    const deferredVal = await prodHost.read(res2.d);
    expect(deferredVal).toEqual({ z: 9 });
    expect(Object.isFrozen(deferredVal)).toBe(false);

    prodHost.abort(call2).discard();

    // Leak check STILL fires in production mode.
    const callLeak = prodHost.run(handleEntry, { leak: true }, { services: {} });
    await expect(callLeak).rejects.toThrow(/unfulfilled stream custody/);
    prodHost.abort(callLeak).discard();

    // 3. Cross-space `into` preserves target-space response HandleExtractor in production mode without snapshotting facts.
    let innerCarrierExtractorCalls = 0;
    let drainedInnerResStream = false;

    interface InnerCarrier {
      readonly innerStream: ManagedStream<number, never>;
    }

    const outerSpace = defineFacts<
      { trigger: boolean },
      { carrier: InnerCarrier; ok: boolean }
    >();
    const innerSpace = defineFacts<
      { trigger: boolean },
      { carrier: InnerCarrier; ok: boolean }
    >({
      response: {
        carrier: v => {
          innerCarrierExtractorCalls += 1;
          return v.innerStream;
        },
      },
    });

    const innerPipe = innerSpace.compose({
      entry: { trigger: required },
      exit: { carrier: required, ok: required },
      ending: innerSpace.defineStage({
        name: 'inner-end',
        request: { needs: { trigger: required } },
        return: { carrier: required, ok: required },
        execute: async (_facts, scope) => ({
          ok: true,
          carrier: {
            innerStream: scope.createStream(async function* () {
              try { yield ok(123); } finally { drainedInnerResStream = true; }
            }),
          },
        }),
      }),
    });

    const outerBridge = outerSpace.defineStage({
      name: 'outer-passthrough-bridge',
      request: { needs: { trigger: required } },
      into: {
        toInner: {
          target: innerSpace,
          response: { needs: { ok: required } },
        },
      },
      execute: async (facts, scope) => await scope.into.toInner(facts),
    });

    const crossProdEntry = asEntry(outerSpace.compose({
      entry: { trigger: required },
      exit: { carrier: required, ok: required },
      ending: outerBridge,
      targets: { toInner: innerPipe },
    }));

    const callCross = prodHost.run(crossProdEntry, { trigger: true }, { services: {} });
    await callCross;
    prodHost.abort(callCross).discard();

    prodHost.close();
    host.close();
    await Promise.allSettled(bg);

    expect(drainedStream).toBe(true);
    expect(drainedInnerResStream).toBe(true);
    expect(innerCarrierExtractorCalls).toBeGreaterThan(0);
  });
});
