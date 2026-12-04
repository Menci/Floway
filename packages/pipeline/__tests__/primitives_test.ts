import { describe, expect, it } from 'vitest';

import {
  asEntry,
  createHostScope,
  defineFacts,
  deleteHeader,
  err,
  filterHeaders,
  getHeader,
  getHeaders,
  hasHeader,
  headersToPlainEntries,
  isSecret,
  ok,
  optional,
  required,
  secret,
  setHeader,
} from '../src/index.ts';
import type { HandleExtractors, HttpHeaders, LogEntry, ManagedStream, Result } from '../src/index.ts';
import { deepFreeze, TEST_MODE } from '../src/mode.ts';
import { unwrapSecret } from '../src/transport.ts';

const INSPECT_CUSTOM = Symbol.for('nodejs.util.inspect.custom');

describe('Floway pipeline primitives', () => {
  it('constructs and narrows ok and err Result values', () => {
    const good: Result<number, string> = ok(42);
    const bad: Result<number, string> = err('failed');

    expect(good.ok).toBe(true);
    if (good.ok) expect(good.value).toBe(42);

    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.error).toBe('failed');
  });

  it('preserves secrecy through Secret.map and redacts across string, JSON, and inspect', () => {
    const token = secret('sk-live-secret-123');
    const bearer = token.map(value => `Bearer ${value}`);

    expect(isSecret(token)).toBe(true);
    expect(isSecret(bearer)).toBe(true);
    expect(isSecret('plain')).toBe(false);
    expect(isSecret({ toString: () => '[REDACTED]' })).toBe(false);

    expect(unwrapSecret(token)).toBe('sk-live-secret-123');
    expect(unwrapSecret(bearer)).toBe('Bearer sk-live-secret-123');
    expect(unwrapSecret('plain')).toBe('plain');

    expect(token.toString()).toBe('[REDACTED]');
    expect(`${bearer}`).toBe('[REDACTED]');
    expect(JSON.stringify({ auth: bearer })).toBe('{"auth":"[REDACTED]"}');
    expect((bearer as unknown as Record<symbol, () => string>)[INSPECT_CUSTOM]!()).toBe('[REDACTED]');
    expect(Object.keys(bearer)).toEqual([]);
  });

  it('manipulates HttpHeaders immutably, case-insensitively, and preserving multiplicity and secrecy', () => {
    const auth = secret('Bearer secret-token');
    const initial: HttpHeaders = [
      ['Authorization', auth],
      ['X-Custom', 'plain-value'],
      ['Set-Cookie', 'a=1'],
      ['set-cookie', 'b=2'],
    ];

    expect(hasHeader(initial, 'authorization')).toBe(true);
    expect(hasHeader(initial, 'missing')).toBe(false);
    expect(() => getHeader(initial, 'AUTHORIZATION')).toThrow(TypeError);
    expect(() => getHeaders(initial, 'authorization')).toThrow(TypeError);
    expect(() => headersToPlainEntries(initial)).toThrow(TypeError);
    expect(getHeader(initial, 'x-custom')).toBe('plain-value');
    expect(getHeaders(initial, 'SET-COOKIE')).toEqual(['a=1', 'b=2']);

    const replaced = setHeader(initial, 'set-cookie', 'only=1');
    expect(getHeaders(replaced, 'set-cookie')).toEqual(['only=1']);
    expect(replaced.find(([name]) => name.toLowerCase() === 'authorization')?.[1]).toBe(auth);

    const added = setHeader(initial, 'Content-Type', 'application/json');
    expect(getHeader(added, 'content-type')).toBe('application/json');

    const deleted = deleteHeader(initial, 'set-cookie');
    expect(hasHeader(deleted, 'set-cookie')).toBe(false);
    expect(deleted.length).toBe(2);

    const filtered = filterHeaders(initial, name => name.toLowerCase() !== 'authorization');
    expect(hasHeader(filtered, 'authorization')).toBe(false);
    expect(getHeaders(filtered, 'set-cookie')).toEqual(['a=1', 'b=2']);
    expect(headersToPlainEntries(filtered)).toEqual([
      ['X-Custom', 'plain-value'],
      ['Set-Cookie', 'a=1'],
      ['set-cookie', 'b=2'],
    ]);
  });

  it('redacts Secret values in structured logs, keeps thrown plain objects in error, and distinguishes shared DAG objects from true cycles', async () => {
    const space = defineFacts<{ token: ReturnType<typeof secret<string>> }, { ok: boolean }>();
    const cause = new Error('root-cause');
    const boom = new Error('outer-error', { cause });
    const thrownPlainObject = { code: 'E_UPSTREAM', status: 502 };
    const sharedDagNode = { id: 1, tag: 'shared' };
    const cyclicNode: Record<string, unknown> = { label: 'loop' };
    cyclicNode.self = cyclicNode;

    const terminal = space.defineStage({
      name: 'logger-stage',
      request: { needs: { token: required } },
      return: { ok: required },
      execute: async (facts, scope) => {
        scope.log.info('handling request', {
          token: facts.token,
          nested: { auth: facts.token, items: [facts.token, 'visible'] },
          dag: { first: sharedDagNode, second: sharedDagNode },
          cycle: cyclicNode,
        });
        scope.log.error('reported error', boom, { credential: facts.token });
        scope.log.error('reported plain object error', thrownPlainObject);
        return { ok: true };
      },
    });

    const entry = asEntry(space.compose({
      entry: { token: required },
      exit: { ok: required },
      ending: terminal,
    }));

    const logs: LogEntry[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      log: entryLog => { logs.push(entryLog); },
    });

    const call = host.run(entry, { token: secret('top-secret') }, { services: {} });
    await call;
    host.abort(call).discard();
    host.close();

    expect(logs).toHaveLength(3);
    expect(logs[0]?.fields).toEqual({
      stage: 'logger-stage',
      token: '[REDACTED]',
      nested: { auth: '[REDACTED]', items: ['[REDACTED]', 'visible'] },
      dag: { first: { id: 1, tag: 'shared' }, second: { id: 1, tag: 'shared' } },
      cycle: { label: 'loop', self: '[Circular]' },
    });
    expect(logs[1]?.error).toBe(boom);
    expect((logs[1]?.error as Error).cause).toBe(cause);
    expect(logs[1]?.fields).toEqual({
      stage: 'logger-stage',
      credential: '[REDACTED]',
    });
    expect(logs[2]?.error).toBe(thrownPlainObject);
    expect(logs[2]?.fields).toEqual({ stage: 'logger-stage' });
  });

  it('deep-freezes in TEST_MODE while skipping visited handle-free subtrees, preserving Proxy order and rawJSON across handoffs, rejecting undeclared handles and silent optional-provides drops, and tolerating Object.prototype fact keys', async () => {
    expect(TEST_MODE).toBe(true);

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

    deepFreeze(sharedSubtree);
    expect(Object.isFrozen(sharedSubtree)).toBe(true);
    expect(Object.isFrozen(orderedProxy)).toBe(true);
    expect(Object.isFrozen(bytes)).toBe(false);
    expect(Object.isFrozen(emptyBytes)).toBe(true);
    expect(Reflect.ownKeys(orderedProxy)).toEqual(['b', 'a']);

    const callsAfterFirstFreeze = ownKeysCalls;
    deepFreeze({ wrapper: sharedSubtree });
    expect(ownKeysCalls).toBe(callsAfterFirstFreeze);

    // Real pipeline handoff preserves JSON.rawJSON and Proxy ownKeys order by identity, and handles Object.prototype key names cleanly.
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
        if (facts.constructor !== null) {
          scope.discard(facts.constructor.s);
        }
        return { echoed: facts.payload, toString: `${facts.toString}:${facts.valueOf}` };
      },
    });

    const handoffEntry = asEntry(protoExtractorSpace.compose({
      entry: { payload: required, toString: required, valueOf: required, constructor: required },
      exit: { echoed: required, toString: required },
      stages: [passthrough],
      ending: echoEnd,
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, log: () => {} });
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

    // Exercise live ManagedStream custody transfer under the `'constructor'` fact key via Map-backed HandleExtractors.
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
    const ctorHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { ctorBg.push(p); }, log: () => {} });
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
      through: {
        request: { needs: { keep: required }, provides: { keep: optional } },
      },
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

    // Undeclared handle inside fact value fails loudly in TEST_MODE.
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
    const sneakyHost = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      log: () => {},
    });
    const sCall = sneakyHost.run(sneakyEntry, {}, { services: {} });
    await expect(sCall).rejects.toThrow(/Undeclared handle/);
    sneakyHost.abort(sCall).discard();
    sneakyHost.close();
    await Promise.allSettled(bg);
  });

  it('freezes deeply nested graphs iteratively without stack overflow and never caches mutable Map/Set containers', async () => {
    // Depth 20,000+ chain must freeze without RangeError stack overflow.
    const deepRoot: { next?: unknown } = {};
    let cursor: { next?: unknown } = deepRoot;
    for (let i = 0; i < 20_000; i += 1) {
      const next: { next?: unknown } = {};
      cursor.next = next;
      cursor = next;
    }
    deepFreeze(deepRoot);
    expect(Object.isFrozen(deepRoot)).toBe(true);
    expect(Object.isFrozen(cursor)).toBe(true);

    // Mutating a Map or Set after an initial deepFreeze must not bypass handle detection.
    const mapHolder = { map: new Map<string, unknown>() };
    const setHolder = { set: new Set<unknown>() };
    deepFreeze(mapHolder);
    deepFreeze(setHolder);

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
            expect(() => deepFreeze(mapHolder)).toThrow(/Undeclared handle/);
            setHolder.set.add(s);
            expect(() => deepFreeze(setHolder)).toThrow(/Undeclared handle/);
          } finally {
            scope.discard(s);
          }
          return { ok: true };
        },
      }),
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, log: () => {} });
    const call = host.run(probeEntry, {}, { services: {} });
    expect(await call).toEqual({ ok: true });
    host.abort(call).discard();
    host.close();
    await Promise.allSettled(bg);
  });
});
