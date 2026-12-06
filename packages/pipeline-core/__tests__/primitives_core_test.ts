import { describe, expect, it } from 'vitest';

import {
  compile,
  createHostScope,
  defineFacts,
  err,
  isStream,
  ok,
  optional,
  required,
} from '../src/index.ts';
import type { Result, Stream, StreamExtractors } from '../src/index.ts';
import { freezeFactValue } from '../src/runtime/assertions.ts';

describe('Floway pipeline-core primitives and assertions mode', () => {
  it('constructs and narrows ok and err Result values', () => {
    const good: Result<number, string> = ok(42);
    const bad: Result<number, string> = err('failed');

    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value).toBe(42);

    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('failed');
  });

  it('deep-freezes in assertions mode while skipping visited stream-free subtrees, preserving Proxy order and rawJSON across handoffs, rejecting undeclared streams and silent optional-provides drops, and tolerating Object.prototype fact keys', async () => {
    let ownKeysCalls = 0;
    const orderedTarget = { b: 1, a: 2 };
    const orderedProxy = new Proxy(orderedTarget, {
      ownKeys(target) {
        ownKeysCalls += 1;
        return ['b', 'a', ...Reflect.ownKeys(target).filter(k => k !== 'b' && k !== 'a')];
      },
    });

    const bytes = new Uint8Array([1, 2, 3]);
    const emptyBytes = new Uint8Array(0);
    const raw = (JSON as unknown as { rawJSON: (source: string) => object }).rawJSON('9007199254740993');
    const sharedSubtree = { proxy: orderedProxy, bytes, emptyBytes, raw };

    freezeFactValue(sharedSubtree);
    expect(Object.isFrozen(sharedSubtree)).toBe(true);
    expect(Object.isFrozen(orderedProxy)).toBe(true);
    expect(Object.isFrozen(bytes)).toBe(false);
    expect(Object.isFrozen(emptyBytes)).toBe(true);
    expect(Reflect.ownKeys(orderedProxy)).toEqual(['b', 'a']);

    const callsAfterFirstFreeze = ownKeysCalls;
    freezeFactValue({ wrapper: sharedSubtree });
    expect(ownKeysCalls).toBe(callsAfterFirstFreeze);

    interface ProtoRq {
      readonly payload: { proxy: object; raw: object };
      readonly toString: string;
      readonly valueOf: string;
      readonly constructor: { s: Stream<number, never> } | null;
    }
    const protoExtractorSpace = defineFacts<
      ProtoRq,
      { echoed: { proxy: object; raw: object }; toString: string }
    >({
      streams: {
        request: Object.assign(Object.create(null) as object, {
          constructor: (v: { s: Stream<number, never> }) => v.s,
        }) as unknown as StreamExtractors<ProtoRq>,
      },
    });

    const passthrough = protoExtractorSpace.defineStage({
      name: 'pass-identity',
      needs: { payload: required, toString: required, valueOf: required, constructor: required },
      through: {
        response: { needs: { echoed: required, toString: required } },
      },
      execute: async (facts, scope) => await scope.next(facts),
    });

    const echoEnd = protoExtractorSpace.defineStage({
      name: 'echo-end',
      needs: { payload: required, toString: required, valueOf: required, constructor: required },
      returns: { echoed: required, toString: required },
      execute: async (facts, scope) => {
        if (facts.constructor !== null) scope.discard(facts.constructor.s);
        return { echoed: facts.payload, toString: `${facts.toString}:${facts.valueOf}` };
      },
    });

    const handoffPipeline = compile(protoExtractorSpace.compose('proto-handoff', {
      entry: { payload: required, toString: required, valueOf: required, constructor: required },
      exit: { echoed: required, toString: required },
      stages: [passthrough],
      tail: echoEnd,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const hCall = host.run(
      handoffPipeline,
      { payload: { proxy: orderedProxy, raw }, toString: 'plain-key', valueOf: 'val-key', constructor: null },
      { services: {} },
    );
    const hRes = await hCall;
    expect(hRes.echoed.proxy).toBe(orderedProxy);
    expect(hRes.echoed.raw).toBe(raw);
    expect(Reflect.ownKeys(hRes.echoed.proxy)).toEqual(['b', 'a']);
    expect(hRes.toString).toBe('plain-key:val-key');
    host.cancel(hCall);

    // Exercise live Stream custody transfer under `'constructor'` key via Map-backed StreamExtractors.
    let ctorStreamDrained = false;
    const ctorDriverSpace = defineFacts<Record<never, never>, { tag: string }>();
    const ctorDriverPipeline = compile(ctorDriverSpace.compose('ctor-driver', {
      entry: {},
      exit: { tag: required },
      tail: ctorDriverSpace.defineStage({
        name: 'ctor-driver',
        returns: { tag: required },
        execute: async (_facts, scope) => {
          const s = scope.createStream(async function* () {
            try { yield ok(7); } finally { ctorStreamDrained = true; }
          });
          expect(isStream(s)).toBe(true);
          expect(isStream({})).toBe(false);
          const sub = scope.run(
            handoffPipeline,
            { payload: { proxy: orderedProxy, raw }, toString: 'k', valueOf: 'v', constructor: { s } },
            { services: {} },
          );
          const r = await sub;
          scope.cancel(sub);
          return { tag: r.toString };
        },
      }),
    }));
    const ctorBg: Promise<unknown>[] = [];
    const ctorHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { ctorBg.push(p); }, assertions: true });
    const ctorCall = ctorHost.run(ctorDriverPipeline, {}, { services: {} });
    expect(await ctorCall).toEqual({ tag: 'k:v' });
    ctorHost.cancel(ctorCall);
    ctorHost.close();
    await Promise.allSettled(ctorBg);
    expect(ctorStreamDrained).toBe(true);

    // assertHandoff rejects silent deletion of an already-present key declared optional in provides (not consumed).
    const dropSpace = defineFacts<{ keep: string }, { ok: boolean }>();
    const badDropStage = dropSpace.defineStage({
      name: 'bad-drop-optional-provides',
      needs: { keep: required },
      through: { request: { provides: { keep: optional } } },
      execute: async (_facts, scope) => await scope.next({} as { keep: string }),
    });
    const dropPipeline = compile(dropSpace.compose('drop-check', {
      entry: { keep: required },
      exit: { ok: required },
      stages: [badDropStage],
      tail: dropSpace.defineStage({
        name: 'drop-end',
        needs: { keep: required },
        returns: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    }));
    const dropCall = host.run(dropPipeline, { keep: 'must-stay' }, { services: {} });
    await expect(dropCall).rejects.toThrow(/Non-consumed key "keep" was dropped/);
    host.cancel(dropCall);
    host.close();

    // Undeclared stream inside fact value fails loudly in assertions mode.
    const sneakySpace = defineFacts<Record<never, never>, { sneaky: { hidden: Stream<number, never> } }>();
    const sneakyPipeline = compile(sneakySpace.compose('sneaky', {
      entry: {},
      exit: { sneaky: required },
      tail: sneakySpace.defineStage({
        name: 'sneaky',
        returns: { sneaky: required },
        execute: async (_facts, scope) => ({
          sneaky: { hidden: scope.createStream(async function* () { yield ok(1); }) },
        }),
      }),
    }));

    const bg: Promise<unknown>[] = [];
    const sneakyHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const sCall = sneakyHost.run(sneakyPipeline, {}, { services: {} });
    await expect(sCall).rejects.toThrow(/Undeclared stream/);
    sneakyHost.cancel(sCall);
    sneakyHost.close();
    await Promise.allSettled(bg);
  });

  it('freezes deeply nested graphs iteratively without stack overflow and never caches mutable Map/Set containers', async () => {
    const deepRoot: { next?: unknown } = {};
    let cursor: { next?: unknown } = deepRoot;
    for (let i = 0; i < 20_000; i += 1) {
      const next: { next?: unknown } = {};
      cursor.next = next;
      cursor = next;
    }
    freezeFactValue(deepRoot);
    expect(Object.isFrozen(deepRoot)).toBe(true);
    expect(Object.isFrozen(cursor)).toBe(true);

    const mapHolder = { map: new Map<string, unknown>() };
    const setHolder = { set: new Set<unknown>() };
    freezeFactValue(mapHolder);
    freezeFactValue(setHolder);

    const probeSpace = defineFacts<Record<never, never>, { ok: boolean }>();
    const probePipeline = compile(probeSpace.compose('collection-smuggle', {
      entry: {},
      exit: { ok: required },
      tail: probeSpace.defineStage({
        name: 'collection-smuggle-probe',
        returns: { ok: required },
        execute: async (_facts, scope) => {
          const s = scope.createStream(async function* () { yield ok(1); });
          try {
            mapHolder.map.set('smuggled', s);
            expect(() => freezeFactValue(mapHolder)).toThrow(/Undeclared stream/);
            setHolder.set.add(s);
            expect(() => freezeFactValue(setHolder)).toThrow(/Undeclared stream/);
          } finally {
            scope.discard(s);
          }
          return { ok: true };
        },
      }),
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call = host.run(probePipeline, {}, { services: {} });
    expect(await call).toEqual({ ok: true });
    host.cancel(call);
    host.close();
    await Promise.allSettled(bg);
  });
});
