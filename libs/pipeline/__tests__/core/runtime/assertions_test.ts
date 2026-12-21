import { describe, expect, it, vi } from 'vitest';

import type { Resource } from '../../../src/core/resource.ts';
import { freezeValue } from '../../../src/core/runtime/assertions.ts';
import { createScopedResource } from '../../../src/core/runtime/host.ts';
import {
  carryResources,
  compile,
  compose,
  createHostScope,
  defineBranch,
  defineSpace,
  defineStep,
  defineTerminal,
  isResource,
  optional,
  required,
} from '../../../src/index.ts';
import type { LogEntry } from '../../../src/index.ts';

describe('Floway pipeline core primitives, logging, and assertions mode', () => {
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

    const passthrough = defineStep({
      name: 'pass-identity',
      request: {
        needs: {
          payload: required<ProtoReq['payload']>(),
          toString: required<string>(),
          valueOf: required<string>(),
          constructor: required<ProtoReq['constructor']>(),
        },
      },
      response: {
        needs: {
          echoed: required<{ proxy: object; raw: object }>(),
          toString: required<string>(),
        },
      },
      execute: async (req, scope) => await scope.next(req),
    });

    const echoEnd = defineTerminal({
      name: 'echo-end',
      request: {
        payload: required<ProtoReq['payload']>(),
        toString: required<string>(),
        valueOf: required<string>(),
        constructor: required<ProtoReq['constructor']>(),
      },
      response: {
        echoed: required<{ proxy: object; raw: object }>(),
        toString: required<string>(),
      },
      execute: async (req, scope) => {
        if (req.constructor !== null) scope.discard(req.constructor.r);
        return { echoed: req.payload, toString: `${req.toString}:${req.valueOf}` };
      },
    });

    const handoffPipeline = compile(compose({
      name: 'proto-handoff',
      spaces: [protoSpace],
      request: { payload: required, toString: required, valueOf: required, constructor: required },
      response: { echoed: required, toString: required },
      stages: [passthrough, echoEnd],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const hCall = host.run(
      handoffPipeline,
      { payload: { proxy: orderedProxy, raw }, toString: 'plain-key', valueOf: 'val-key', constructor: null },
      {},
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
    const ctorDriverPipeline = compile(compose({
      name: 'ctor-driver',
      spaces: [ctorDriverSpace],
      request: {},
      response: { tag: required },
      stages: [defineTerminal({
        name: 'ctor-driver',
        response: { tag: required<string>() },
        execute: async (_req, scope) => {
          const r = createScopedResource(scope, {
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
            {},
          );
          const res = await sub;
          scope.cancel(sub);
          return { tag: res.toString };
        },
      })],
    }));
    const ctorBg: Promise<unknown>[] = [];
    const ctorHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { ctorBg.push(p); } });
    const ctorCall = ctorHost.run(ctorDriverPipeline, {}, {});
    expect(await ctorCall).toEqual({ tag: 'k:v' });
    ctorHost.cancel(ctorCall);
    ctorHost.close();
    await Promise.allSettled(ctorBg);
    expect(ctorDisposed).toBe(true);

    // assertHandoff rejects silent deletion of an already-present key declared optional in provides (not consumed).
    const dropSpace = defineSpace<{ keep: string }, { ok: boolean }>();
    const badDropStage = defineStep({
      name: 'bad-drop-optional-provides',
      request: { needs: { keep: required<string>() }, provides: { keep: optional<string>() } },
      execute: async (_req, scope) => await scope.next({} as never),
    });
    const dropPipeline = compile(compose({
      name: 'drop-check',
      spaces: [dropSpace],
      request: { keep: required },
      response: { ok: required },
      stages: [
        badDropStage,
        defineTerminal({
          name: 'drop-end',
          request: { keep: required<string>() },
          response: { ok: required<boolean>() },
          execute: async () => ({ ok: true }),
        }),
      ],
    }));
    const dropCall = host.run(dropPipeline, { keep: 'must-stay' }, {});
    await expect(dropCall).rejects.toThrow(/Non-consumed key "keep" was dropped/);
    host.cancel(dropCall);
    host.close();

    // Bidirectional carryResources assertions:
    // (a) Undeclared resource inside composite value fails loudly in assertions mode.
    const checkSpace = defineSpace<
      { mode: 'undeclared' | 'phantom' },
      { box: { hidden?: Resource<number> } }
    >();
    const checkPipeline = compile(compose({
      name: 'carrier-check',
      spaces: [checkSpace],
      request: { mode: required },
      response: { box: required },
      stages: [defineTerminal({
        name: 'carrier-check-tail',
        request: { mode: required<'undeclared' | 'phantom'>() },
        response: { box: required<{ hidden?: Resource<number> }>() },
        execute: async (req, scope) => {
          const r = createScopedResource(scope, {
            setup: () => ({ open: () => 1, dispose: () => {} }),
          });
          if (req.mode === 'undeclared') {
            return { box: { hidden: r } };
          }
          // Phantom: r declared in carryResources, not reachable inside the returned object.
          return { box: carryResources({}, r) };
        },
      })],
    }));

    const bg: Promise<unknown>[] = [];
    const checkHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });

    const undeclaredCall = checkHost.run(checkPipeline, { mode: 'undeclared' }, {});
    await expect(undeclaredCall).rejects.toThrow(/Undeclared resource/);
    checkHost.cancel(undeclaredCall);

    const phantomCall = checkHost.run(checkPipeline, { mode: 'phantom' }, {});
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
    const probePipeline = compile(compose({
      name: 'collection-smuggle',
      spaces: [probeSpace],
      request: {},
      response: { ok: required },
      stages: [defineTerminal({
        name: 'collection-smuggle-probe',
        response: { ok: required<boolean>() },
        execute: async (_req, scope) => {
          const r = createScopedResource(scope, {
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
      })],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(probePipeline, {}, {});
    expect(await call).toEqual({ ok: true });
    host.cancel(call);
    host.close();
    await Promise.allSettled(bg);
  });

  it('stamps stage names onto scope.log entries across steps, branches, child resources, and nested scope.run while keeping HostScope free of .log', async () => {
    const space = defineSpace<{ n: number }, { out: number }>();
    const boom = new Error('sample-err');

    const innerCompiled = compile(compose({
      name: 'inner-log',
      spaces: [space],
      request: { n: required },
      response: { out: required },
      stages: [defineTerminal({
        name: 'inner:terminal',
        request: { n: required<number>() },
        response: { out: required<number>() },
        execute: async (req, scope) => {
          scope.log.error('inner failure', boom, { n: req.n });
          return { out: req.n * 2 };
        },
      })],
    }));

    const branchTarget = compose({
      name: 'branch-log-target',
      spaces: [space],
      request: { n: required },
      response: { out: required },
      stages: [defineTerminal({
        name: 'target:terminal',
        request: { n: required<number>() },
        response: { out: required<number>() },
        execute: async (req, scope) => {
          const r = createScopedResource(scope, {
            setup: ({ scope: childScope, control }) => ({
              open: () => {
                childScope.log.debug('resource opened');
                control.finish();
                return req.n + 1;
              },
              dispose: () => {},
            }),
          });
          const value = scope.open(r);
          const sub = scope.run(innerCompiled, { n: value }, {});
          const subRes = await sub;
          scope.cancel(sub);
          return subRes;
        },
      })],
    });

    const stepStage = defineStep({
      name: 'outer:step',
      request: { needs: { n: required<number>() } },
      response: { needs: { out: required<number>() } },
      execute: async (req, scope) => {
        expect(Object.keys(scope.log).sort()).toEqual(['debug', 'error', 'info', 'warn']);
        scope.log.info('step entering', { n: req.n });
        return await scope.next(req);
      },
    });

    const branchStage = defineBranch({
      name: 'outer:branch',
      request: { n: required<number>() },
      to: { go: { response: { needs: { out: required<number>() } } } },
      execute: async (req, scope) => {
        scope.log.warn('branch routing');
        return await scope.to.go(req);
      },
    });

    const outerCompiled = compile(compose({
      name: 'outer-log',
      spaces: [space],
      request: { n: required },
      response: { out: required },
      stages: [stepStage, branchStage.to({ go: branchTarget })],
    }));

    const entries: LogEntry[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      onLog: entry => { entries.push(entry); },
    });
    expect('log' in host).toBe(false);

    const call = host.run(outerCompiled, { n: 3 }, {});
    expect(await call).toEqual({ out: 8 });
    host.cancel(call);
    host.close();

    expect(entries).toEqual([
      { level: 'info', stage: 'outer:step', message: 'step entering', fields: { n: 3 } },
      { level: 'warn', stage: 'outer:branch', message: 'branch routing' },
      { level: 'debug', stage: 'target:terminal', message: 'resource opened' },
      { level: 'error', stage: 'inner:terminal', message: 'inner failure', error: boom, fields: { n: 4 } },
    ]);

    // Omitting onLog routes entries through defaultLogSink without throwing.
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const defaultLogHost = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const defaultLogCall = defaultLogHost.run(outerCompiled, { n: 1 }, {});
      expect(await defaultLogCall).toEqual({ out: 4 });
      defaultLogHost.cancel(defaultLogCall);
      defaultLogHost.close();
      expect(infoSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(debugSpy).toHaveBeenCalledTimes(1);
      expect(errorSpy).toHaveBeenCalledTimes(1);
    } finally {
      debugSpy.mockRestore();
      infoSpy.mockRestore();
      warnSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
