import { afterEach, describe, expect, it, vi } from 'vitest';

import type { Deferred, ManagedStream } from '../src/index.ts';

describe('Floway pipeline production mode (TEST_MODE === false)', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it('disables deep-freeze and runtime contract checks, short-circuits zero-handle discovery, preserves cross-space optional-provides extractors, and retains custody and leak checks', async () => {
    vi.stubEnv('VITEST', 'false');
    vi.resetModules();

    const prod = await import('../src/index.ts');
    const mode = await import('../src/mode.ts');
    expect(mode.TEST_MODE).toBe(false);

    let extractorCalls = 0;

    interface ProdRq {
      readonly nested: { count: number };
      readonly candidate?: string;
    }
    interface ProdRs {
      readonly outcome: { readonly stream?: ManagedStream<{ n: number }, never>; readonly value?: { x: number } };
      readonly future: unknown;
    }

    const space = prod.defineFacts<ProdRq, ProdRs>({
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
        request: { needs: { nested: prod.required } },
        response: { needs: { outcome: prod.required } },
      },
      execute: async (facts, scope) => {
        expect(Object.isFrozen(facts)).toBe(false);
        expect(Object.isFrozen(facts.nested)).toBe(false);
        return await scope.next(facts);
      },
    });

    const scalarEnd = space.defineStage({
      name: 'scalar-end',
      request: { needs: { nested: prod.required } },
      return: { outcome: prod.required },
      execute: async facts => ({ outcome: { value: { x: facts.nested.count } } }),
    });

    const scalarEntry = prod.asEntry(space.compose({
      entry: { nested: prod.required },
      exit: { outcome: prod.required },
      stages: [passStage],
      ending: scalarEnd,
    }));

    const host = prod.createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      log: () => {},
    });

    // Runtime entry check is skipped in production (extra undeclared key does not throw in production mode).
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
    const handleSpace = prod.defineFacts<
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
      request: { needs: { leak: prod.required } },
      return: { outcome: prod.required, d: prod.required },
      execute: async (facts, scope) => {
        const s = scope.createStream(async function* () {
          try {
            yield prod.ok({ n: 1 });
          } finally {
            drainedStream = true;
          }
        });
        if (facts.leak) {
          scope.createStream(async function* () { yield prod.ok({ n: 2 }); });
        }
        const d = scope.createDeferred(async () => ({ z: 9 }));
        return { outcome: { stream: s }, d };
      },
    });

    const handleEntry = prod.asEntry(handleSpace.compose({
      entry: { leak: prod.required },
      exit: { outcome: prod.required, d: prod.required },
      ending: handleEnd,
    }));

    const bg: Promise<unknown>[] = [];
    const prodHost = prod.createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      log: () => {},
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

    // 3. Cross-space `into` with unmodified optional `provides` preserves outer space's HandleExtractor in production mode!
    let outerCarrierExtractorCalls = 0;
    let innerCarrierExtractorCalls = 0;
    let drainedInnerResStream = false;

    const outerSpace = prod.defineFacts<
      { trigger: boolean },
      { carrier: { outerStream: ManagedStream<string, never> }; ok: boolean }
    >({
      response: {
        carrier: v => {
          outerCarrierExtractorCalls += 1;
          return v.outerStream;
        },
      },
    });
    const innerSpace = prod.defineFacts<
      { trigger: boolean },
      { carrier: { innerStream: ManagedStream<number, never> }; ok: boolean }
    >({
      response: {
        carrier: v => {
          innerCarrierExtractorCalls += 1;
          return v.innerStream;
        },
      },
    });

    const innerPipe = innerSpace.compose({
      entry: { trigger: prod.required },
      exit: { carrier: prod.required, ok: prod.required },
      ending: innerSpace.defineStage({
        name: 'inner-end',
        request: { needs: { trigger: prod.required } },
        return: { carrier: prod.required, ok: prod.required },
        execute: async (_facts, scope) => ({
          ok: true,
          carrier: {
            innerStream: scope.createStream(async function* () {
              try { yield prod.ok(123); } finally { drainedInnerResStream = true; }
            }),
          },
        }),
      }),
    });

    const outerBridge = outerSpace.defineStage({
      name: 'outer-optional-bridge',
      request: { needs: { trigger: prod.required } },
      into: {
        toInner: {
          target: innerSpace,
          // `carrier` is OPTIONAL in response provides and left UNMODIFIED by the bridge -> must keep innerSpace's extractor!
          response: { needs: { ok: prod.required }, provides: { carrier: prod.optional } },
        },
      },
      execute: async (facts, scope) => await scope.into.toInner(facts) as unknown as { ok: boolean },
    });

    const crossProdEntry = prod.asEntry(outerSpace.compose({
      entry: { trigger: prod.required },
      exit: { carrier: prod.required, ok: prod.required },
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
    expect(outerCarrierExtractorCalls).toBe(0);
  });
});
