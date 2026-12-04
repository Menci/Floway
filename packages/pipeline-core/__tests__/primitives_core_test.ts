import { describe, expect, it } from 'vitest';

import { deepFreeze } from '../src/assertions.ts';
import {
  asEntry,
  createHostScope,
  defineFacts,
  err,
  isManagedStream,
  ok,
  optional,
  required,
} from '../src/index.ts';
import type { HandleExtractors, ManagedStream, Result } from '../src/index.ts';

describe('Floway pipeline-core primitives and strict mode', () => {
  it('constructs and narrows ok and err Result values', () => {
    const good: Result<number, string> = ok(42);
    const bad: Result<number, string> = err('failed');

    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value).toBe(42);

    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('failed');
  });

  it('deep-freezes in strict mode while skipping visited handle-free subtrees, preserving Proxy order and rawJSON across handoffs, rejecting undeclared handles and silent optional-provides drops, and tolerating Object.prototype fact keys', async () => {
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

    deepFreeze(sharedSubtree, isManagedStream);
    expect(Object.isFrozen(sharedSubtree)).toBe(true);
    expect(Object.isFrozen(orderedProxy)).toBe(true);
    expect(Object.isFrozen(bytes)).toBe(false);
    expect(Object.isFrozen(emptyBytes)).toBe(true);
    expect(Reflect.ownKeys(orderedProxy)).toEqual(['b', 'a']);

    const callsAfterFirstFreeze = ownKeysCalls;
    deepFreeze({ wrapper: sharedSubtree }, isManagedStream);
    expect(ownKeysCalls).toBe(callsAfterFirstFreeze);

    interface ProtoRq {
      readonly payload: { proxy: object; raw: object };
      readonly toString: string;
      readonly valueOf: string;
      readonly constructor: { s: ManagedStream<number, never> } | null;
    }
    const protoExtractorSpace = defineFacts<
      ProtoRq,
      { echoed: { proxy: object; raw: object }; toString: string }
    >({
      request: Object.assign(Object.create(null) as object, {
        constructor: (v: { s: ManagedStream<number, never> }) => v.s,
      }) as unknown as HandleExtractors<ProtoRq>,
    });

    const passthrough = protoExtractorSpace.defineStage({
      name: 'pass-identity',
      through: {
        request: { needs: { payload: required, toString: required, valueOf: required, constructor: required } },
        response: { needs: { echoed: required, toString: required } },
      },
      execute: async (facts, scope) => await scope.next(facts),
    });

    const echoEnd = protoExtractorSpace.defineStage({
      name: 'echo-end',
      request: { needs: { payload: required, toString: required, valueOf: required, constructor: required } },
      return: { echoed: required, toString: required },
      execute: async (facts, scope) => {
        if (facts.constructor !== null) scope.discard(facts.constructor.s);
        return { echoed: facts.payload, toString: `${facts.toString}:${facts.valueOf}` };
      },
    });

    const handoffEntry = asEntry(protoExtractorSpace.compose({
      entry: { payload: required, toString: required, valueOf: required, constructor: required },
      exit: { echoed: required, toString: required },
      stages: [passthrough],
      ending: echoEnd,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const hCall = host.run(
      handoffEntry,
      { payload: { proxy: orderedProxy, raw }, toString: 'plain-key', valueOf: 'val-key', constructor: null },
      { services: {} },
    );
    const hRes = await hCall;
    expect(hRes.echoed.proxy).toBe(orderedProxy);
    expect(hRes.echoed.raw).toBe(raw);
    expect(Reflect.ownKeys(hRes.echoed.proxy)).toEqual(['b', 'a']);
    expect(hRes.toString).toBe('plain-key:val-key');
    host.abort(hCall).discard();

    // Exercise live ManagedStream custody transfer under `'constructor'` key via Map-backed HandleExtractors.
    let ctorStreamDrained = false;
    const ctorDriverSpace = defineFacts<Record<never, never>, { tag: string }>();
    const ctorDriverEntry = asEntry(ctorDriverSpace.compose({
      entry: {},
      exit: { tag: required },
      ending: ctorDriverSpace.defineStage({
        name: 'ctor-driver',
        return: { tag: required },
        execute: async (_facts, scope) => {
          const s = scope.createStream(async function* () {
            try { yield ok(7); } finally { ctorStreamDrained = true; }
          });
          const sub = scope.run(
            handoffEntry,
            { payload: { proxy: orderedProxy, raw }, toString: 'k', valueOf: 'v', constructor: { s } },
            { services: {} },
          );
          const r = await sub;
          scope.abort(sub).discard();
          return { tag: r.toString };
        },
      }),
    }));
    const ctorBg: Promise<unknown>[] = [];
    const ctorHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { ctorBg.push(p); }, strict: true });
    const ctorCall = ctorHost.run(ctorDriverEntry, {}, { services: {} });
    expect(await ctorCall).toEqual({ tag: 'k:v' });
    ctorHost.abort(ctorCall).discard();
    ctorHost.close();
    await Promise.allSettled(ctorBg);
    expect(ctorStreamDrained).toBe(true);

    // checkHandoff rejects silent deletion of an already-present key declared optional in provides (not consumed).
    const dropSpace = defineFacts<{ keep: string }, { ok: boolean }>();
    const badDropStage = dropSpace.defineStage({
      name: 'bad-drop-optional-provides',
      through: { request: { needs: { keep: required }, provides: { keep: optional } } },
      execute: async (_facts, scope) => await scope.next({} as { keep: string }),
    });
    const dropEntry = asEntry(dropSpace.compose({
      entry: { keep: required },
      exit: { ok: required },
      stages: [badDropStage],
      ending: dropSpace.defineStage({
        name: 'drop-end',
        request: { needs: { keep: required } },
        return: { ok: required },
        execute: async () => ({ ok: true }),
      }),
    }));
    const dropCall = host.run(dropEntry, { keep: 'must-stay' }, { services: {} });
    await expect(dropCall).rejects.toThrow(/Non-consumed key "keep" was dropped/);
    host.abort(dropCall).discard();
    host.close();

    // Undeclared handle inside fact value fails loudly in strict mode.
    const sneakySpace = defineFacts<Record<never, never>, { sneaky: { hidden: ManagedStream<number, never> } }>();
    const sneakyEntry = asEntry(sneakySpace.compose({
      entry: {},
      exit: { sneaky: required },
      ending: sneakySpace.defineStage({
        name: 'sneaky',
        return: { sneaky: required },
        execute: async (_facts, scope) => ({
          sneaky: { hidden: scope.createStream(async function* () { yield ok(1); }) },
        }),
      }),
    }));

    const bg: Promise<unknown>[] = [];
    const sneakyHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, strict: true });
    const sCall = sneakyHost.run(sneakyEntry, {}, { services: {} });
    await expect(sCall).rejects.toThrow(/Undeclared handle/);
    sneakyHost.abort(sCall).discard();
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
    deepFreeze(deepRoot, isManagedStream);
    expect(Object.isFrozen(deepRoot)).toBe(true);
    expect(Object.isFrozen(cursor)).toBe(true);

    const mapHolder = { map: new Map<string, unknown>() };
    const setHolder = { set: new Set<unknown>() };
    deepFreeze(mapHolder, isManagedStream);
    deepFreeze(setHolder, isManagedStream);

    const probeSpace = defineFacts<Record<never, never>, { ok: boolean }>();
    const probeEntry = asEntry(probeSpace.compose({
      entry: {},
      exit: { ok: required },
      ending: probeSpace.defineStage({
        name: 'collection-smuggle-probe',
        return: { ok: required },
        execute: async (_facts, scope) => {
          const s = scope.createStream(async function* () { yield ok(1); });
          try {
            mapHolder.map.set('smuggled', s);
            expect(() => deepFreeze(mapHolder, isManagedStream)).toThrow(/Undeclared handle/);
            setHolder.set.add(s);
            expect(() => deepFreeze(setHolder, isManagedStream)).toThrow(/Undeclared handle/);
          } finally {
            scope.discard(s);
          }
          return { ok: true };
        },
      }),
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, strict: true });
    const call = host.run(probeEntry, {}, { services: {} });
    expect(await call).toEqual({ ok: true });
    host.abort(call).discard();
    host.close();
    await Promise.allSettled(bg);
  });
});
