import { describe, expect, it } from 'vitest';

import {
  carryResources,
  compile,
  createHostScope,
  defineSpace,
  isResource,
  optional,
  required,
} from '../src/index.ts';
import type { Resource } from '../src/index.ts';
import { freezeValue } from '../src/runtime/assertions.ts';

describe('Floway pipeline-core primitives and assertions mode', () => {
  it('deep-freezes in assertions mode while skipping visited resource-free subtrees, preserving Proxy order and rawJSON across handoffs, rejecting undeclared or phantom carried resources and silent optional-provides drops, and tolerating Object.prototype keys', async () => {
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

    freezeValue(sharedSubtree);
    expect(Object.isFrozen(sharedSubtree)).toBe(true);
    expect(Object.isFrozen(orderedProxy)).toBe(true);
    expect(Object.isFrozen(bytes)).toBe(false);
    expect(Object.isFrozen(emptyBytes)).toBe(true);
    expect(Reflect.ownKeys(orderedProxy)).toEqual(['b', 'a']);

    const callsAfterFirstFreeze = ownKeysCalls;
    freezeValue({ wrapper: sharedSubtree });
    expect(ownKeysCalls).toBe(callsAfterFirstFreeze);

    interface ProtoReq {
      readonly payload: { proxy: object; raw: object };
      readonly toString: string;
      readonly valueOf: string;
      readonly constructor: { r: Resource<number> } | null;
    }
    const protoSpace = defineSpace<
      ProtoReq,
      { echoed: { proxy: object; raw: object }; toString: string }
    >();

    const passthrough = protoSpace.defineStage({
      name: 'pass-identity',
      needs: { payload: required, toString: required, valueOf: required, constructor: required },
      through: {
        response: { needs: { echoed: required, toString: required } },
      },
      execute: async (req, scope) => await scope.next(req),
    });

    const echoEnd = protoSpace.defineStage({
      name: 'echo-end',
      needs: { payload: required, toString: required, valueOf: required, constructor: required },
      returns: { echoed: required, toString: required },
      execute: async (req, scope) => {
        if (req.constructor !== null) scope.discard(req.constructor.r);
        return { echoed: req.payload, toString: `${req.toString}:${req.valueOf}` };
      },
    });

    const handoffPipeline = compile(protoSpace.compose('proto-handoff', {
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

    // Exercise live Resource custody transfer under `'constructor'` key via carryResources.
    let ctorDisposed = false;
    const ctorDriverSpace = defineSpace<Record<never, never>, { tag: string }>();
    const ctorDriverPipeline = compile(ctorDriverSpace.compose('ctor-driver', {
      entry: {},
      exit: { tag: required },
      tail: ctorDriverSpace.defineStage({
        name: 'ctor-driver',
        returns: { tag: required },
        execute: async (_req, scope) => {
          const r = scope.createResource({
            setup: () => ({
              open: () => 7,
              dispose: async () => {
                await Promise.resolve();
                ctorDisposed = true;
              },
            }),
          });
          expect(isResource(r)).toBe(true);
          expect(isResource({})).toBe(false);
          const sub = scope.run(
            handoffPipeline,
            {
              payload: { proxy: orderedProxy, raw },
              toString: 'k',
              valueOf: 'v',
              constructor: carryResources({ r }, r),
            },
            { services: {} },
          );
          const res = await sub;
          scope.cancel(sub);
          return { tag: res.toString };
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
    expect(ctorDisposed).toBe(true);

    // assertHandoff rejects silent deletion of an already-present key declared optional in provides (not consumed).
    const dropSpace = defineSpace<{ keep: string }, { ok: boolean }>();
    const badDropStage = dropSpace.defineStage({
      name: 'bad-drop-optional-provides',
      needs: { keep: required },
      through: { request: { provides: { keep: optional } } },
      execute: async (_req, scope) => await scope.next({} as { keep: string }),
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

    // Bidirectional carryResources assertions:
    // (a) Undeclared resource inside composite value fails loudly in assertions mode.
    const checkSpace = defineSpace<
      { mode: 'undeclared' | 'phantom' },
      { box: { hidden?: Resource<number> } }
    >();
    const checkPipeline = compile(checkSpace.compose('carrier-check', {
      entry: { mode: required },
      exit: { box: required },
      tail: checkSpace.defineStage({
        name: 'carrier-check-tail',
        needs: { mode: required },
        returns: { box: required },
        execute: async (req, scope) => {
          const r = scope.createResource({
            setup: () => ({ open: () => 1, dispose: () => {} }),
          });
          if (req.mode === 'undeclared') {
            return { box: { hidden: r } };
          }
          // Phantom: r declared in carryResources, not reachable inside the returned object.
          return { box: carryResources({}, r) };
        },
      }),
    }));

    const bg: Promise<unknown>[] = [];
    const checkHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });

    const undeclaredCall = checkHost.run(checkPipeline, { mode: 'undeclared' }, { services: {} });
    await expect(undeclaredCall).rejects.toThrow(/Undeclared resource/);
    checkHost.cancel(undeclaredCall);

    const phantomCall = checkHost.run(checkPipeline, { mode: 'phantom' }, { services: {} });
    await expect(phantomCall).rejects.toThrow(/Carried resource not found/);
    checkHost.cancel(phantomCall);

    checkHost.close();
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
    freezeValue(deepRoot);
    expect(Object.isFrozen(deepRoot)).toBe(true);
    expect(Object.isFrozen(cursor)).toBe(true);

    const mapHolder = { map: new Map<string, unknown>() };
    const setHolder = { set: new Set<unknown>() };
    freezeValue(mapHolder);
    freezeValue(setHolder);

    const probeSpace = defineSpace<Record<never, never>, { ok: boolean }>();
    const probePipeline = compile(probeSpace.compose('collection-smuggle', {
      entry: {},
      exit: { ok: required },
      tail: probeSpace.defineStage({
        name: 'collection-smuggle-probe',
        returns: { ok: required },
        execute: async (_req, scope) => {
          const r = scope.createResource({
            setup: () => ({ open: () => 1, dispose: () => {} }),
          });
          try {
            mapHolder.map.set('smuggled', r);
            expect(() => freezeValue(mapHolder)).toThrow(/Undeclared resource/);
            setHolder.set.add(r);
            expect(() => freezeValue(setHolder)).toThrow(/Undeclared resource/);
          } finally {
            scope.discard(r);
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
