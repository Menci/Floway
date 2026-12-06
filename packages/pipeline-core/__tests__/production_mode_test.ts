import { describe, expect, it } from 'vitest';

import { compile, createHostScope, defineSpace, ok, required } from '../src/index.ts';
import type { Future, Stream } from '../src/index.ts';

describe('Floway pipeline production mode (assertions === false)', () => {
  it('disables deep-freeze and runtime contract checks, short-circuits zero-stream discovery, preserves cross-space extractors, and retains custody and leak checks', async () => {
    let extractorCalls = 0;

    interface ProdReq {
      readonly nested: { count: number };
      readonly candidate?: string;
    }
    interface ProdRes {
      readonly outcome: { readonly stream?: Stream<{ n: number }, never>; readonly value?: { x: number } };
      readonly future: unknown;
    }

    const space = defineSpace<ProdReq, ProdRes>({
      streams: {
        response: {
          outcome: v => {
            extractorCalls += 1;
            return v.stream ?? null;
          },
        },
      },
    });

    // 1. Zero-stream pass-through short-circuits stream discovery completely (0 extractor calls) and leaves values unfrozen.
    const passStage = space.defineStage({
      name: 'pass',
      needs: { nested: required },
      through: {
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
      needs: { nested: required },
      returns: { outcome: required },
      execute: async facts => ({ outcome: { value: { x: facts.nested.count } } }),
    });

    const scalarPipeline = compile(space.compose('scalar', {
      entry: { nested: required },
      exit: { outcome: required },
      stages: [passStage],
      tail: scalarEnd,
    }));

    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      assertions: false,
    });

    // Runtime entry check is skipped when assertions are disabled (extra undeclared key does not throw).
    const inputFacts = { nested: { count: 7 }, extraRuntimeKey: 'allowed-when-unchecked' } as { nested: { count: number } };
    const call1 = host.run(scalarPipeline, inputFacts, { services: {} });
    const res1 = await call1;
    expect(Object.isFrozen(res1)).toBe(false);
    expect(Object.isFrozen(res1.outcome)).toBe(false);
    expect(Object.isFrozen(res1.outcome.value)).toBe(false);
    expect(extractorCalls).toBe(0);
    host.cancel(call1);

    // 2. When streams ARE owned, production discovery uses StreamExtractors, leaves frames/futures unfrozen, and enforces custody + leaks.
    let drainedStream = false;
    const streamSpace = defineSpace<
      { leak: boolean },
      { outcome: { stream: Stream<{ n: number }, never> }; future: Future<{ z: number }> }
    >({
      streams: {
        response: {
          outcome: v => {
            extractorCalls += 1;
            return v.stream;
          },
        },
      },
    });

    const streamEnd = streamSpace.defineStage({
      name: 'stream-end',
      needs: { leak: required },
      returns: { outcome: required, future: required },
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
        const future = scope.createFuture(async () => ({ z: 9 }));
        return { outcome: { stream: s }, future };
      },
    });

    const streamPipeline = compile(streamSpace.compose('stream-and-future', {
      entry: { leak: required },
      exit: { outcome: required, future: required },
      tail: streamEnd,
    }));

    const bg: Promise<unknown>[] = [];
    const prodHost = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: false,
    });

    const call2 = prodHost.run(streamPipeline, { leak: false }, { services: {} });
    const res2 = await call2;
    expect(extractorCalls).toBeGreaterThan(0);

    const frame = await prodHost.openStream(res2.outcome.stream).next();
    expect(frame.done).toBe(false);
    if (!frame.done && frame.value.ok) {
      expect(Object.isFrozen(frame.value)).toBe(false);
      expect(Object.isFrozen(frame.value.value)).toBe(false);
    }

    const futureVal = await res2.future.read();
    expect(futureVal).toEqual({ z: 9 });
    expect(Object.isFrozen(futureVal)).toBe(false);

    prodHost.cancel(call2);

    // Leak check STILL fires in production mode.
    const callLeak = prodHost.run(streamPipeline, { leak: true }, { services: {} });
    await expect(callLeak).rejects.toThrow(/unfulfilled stream custody/);
    prodHost.cancel(callLeak);

    // 3. Cross-space `into` preserves target-space response StreamExtractor in production mode without snapshotting facts.
    let innerCarrierExtractorCalls = 0;
    let drainedInnerResStream = false;

    interface InnerCarrier {
      readonly innerStream: Stream<number, never>;
    }

    const outerSpace = defineSpace<
      { trigger: boolean },
      { carrier: InnerCarrier; ok: boolean }
    >();
    const innerSpace = defineSpace<
      { trigger: boolean },
      { carrier: InnerCarrier; ok: boolean }
    >({
      streams: {
        response: {
          carrier: v => {
            innerCarrierExtractorCalls += 1;
            return v.innerStream;
          },
        },
      },
    });

    const innerPipe = innerSpace.compose('inner-pipe', {
      entry: { trigger: required },
      exit: { carrier: required, ok: required },
      tail: innerSpace.defineStage({
        name: 'inner-end',
        needs: { trigger: required },
        returns: { carrier: required, ok: required },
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
      needs: { trigger: required },
      into: {
        toInner: {
          space: innerSpace,
          response: { needs: { ok: required } },
        },
      },
      execute: async (facts, scope) => await scope.into.toInner(facts),
    });

    const crossProdPipeline = compile(outerSpace.compose('cross-prod', {
      entry: { trigger: required },
      exit: { carrier: required, ok: required },
      tail: outerBridge,
      targets: { toInner: innerPipe },
    }));

    const callCross = prodHost.run(crossProdPipeline, { trigger: true }, { services: {} });
    await callCross;
    prodHost.cancel(callCross);

    prodHost.close();
    host.close();
    await Promise.allSettled(bg);

    expect(drainedStream).toBe(true);
    expect(drainedInnerResStream).toBe(true);
    expect(innerCarrierExtractorCalls).toBeGreaterThan(0);
  });
});
