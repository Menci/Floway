import { inspect } from 'node:util';

import { expect, it, vi } from 'vitest';

import { hostFor } from './run-fixture.ts';
import { asEntry, defineFacts, optional, required, secret } from '../src/index.ts';
import type { Deferred, ManagedStream, Result, Secret } from '../src/index.ts';
import { revealSecret } from '../src/transport.ts';

it('deep-freezes in test mode, preserves references, skips nonempty typed arrays, and prunes already-visited handle-free subtrees', async () => {
  const bytes = new Uint8Array([5, 6]);
  const emptyBytes = new Uint8Array(0);
  let ownKeysVisits = 0;
  const proxiedLeaf = new Proxy({ count: 1 }, {
    ownKeys(target) {
      ownKeysVisits += 1;
      return Reflect.ownKeys(target);
    },
  });
  const shared = Object.freeze({ leaf: proxiedLeaf, bytes, emptyBytes });
  const marked = secret({ shared });
  const frame = { shared };
  const deferred = { shared };

  type Rq = { marked: Secret<{ shared: typeof shared }>; shared: typeof shared };
  type Rs = {
    shared: typeof shared;
    body: ManagedStream<typeof frame, never>;
    metadata: Deferred<typeof deferred>;
  };
  const space = defineFacts<Rq, Rs>();
  const { host, services } = hostFor({});

  const terminal = space.defineStage({
    name: 'immutable-values',
    request: {
      needs: {
        marked: required<Secret<{ shared: typeof shared }>>(),
        shared: required<typeof shared>(),
      },
    },
    return: {
      provides: {
        shared: required<typeof shared>(),
        body: required<ManagedStream<typeof frame, never>>(),
        metadata: required<Deferred<typeof deferred>>(),
      },
    },
    execute: async (facts, scope) => {
      expect(Object.isFrozen(facts)).toBe(true);
      expect(Object.isFrozen(revealSecret(facts.marked))).toBe(true);
      expect(Object.isFrozen(facts.shared.leaf)).toBe(true);
      expect(Object.isFrozen(facts.shared.emptyBytes)).toBe(true);
      expect(facts.shared).toBe(shared);
      expect(facts.shared.bytes).toBe(bytes);
      expect(Object.isFrozen(bytes)).toBe(false);
      expect(ownKeysVisits).toBeGreaterThanOrEqual(1);
      return {
        shared: facts.shared,
        body: scope.createStream(async function* () { yield { ok: true, value: frame }; }),
        metadata: scope.createDeferred(async () => deferred),
      };
    },
  });

  const entry = asEntry(space.compose('freeze', {
    entry: {
      marked: required<Secret<{ shared: typeof shared }>>(),
      shared: required<typeof shared>(),
    },
    exit: {
      shared: required<typeof shared>(),
      body: required<ManagedStream<typeof frame, never>>(),
      metadata: required<Deferred<typeof deferred>>(),
    },
    stages: [],
    ending: terminal,
  }));

  const call = host.run(entry, { marked, shared }, { services });
  const answer = await call;
  expect(answer.shared).toBe(shared);
  expect(Object.isFrozen(answer)).toBe(true);
  const visitsAfterAnswer = ownKeysVisits;

  const cursor = host.read(answer.body);
  const first = await cursor.next();
  expect(first.value).toEqual({ ok: true, value: frame });
  expect(Object.isFrozen(first.value)).toBe(true);
  expect(Object.isFrozen(frame)).toBe(true);
  expect((await cursor.next()).done).toBe(true);
  await expect(host.read(answer.metadata)).resolves.toBe(deferred);
  expect(Object.isFrozen(deferred)).toBe(true);
  expect(ownKeysVisits).toBe(visitsAfterAnswer);

  host.abort(call).discard();
  host.close();
});

it('never caches handle-bearing containers in the WeakSet so reused containers still fail loudly when placed under an undeclared key', async () => {
  interface HttpBox {
    readonly body: ManagedStream<string, never>;
    readonly meta: { readonly label: string };
  }
  type Rs = {
    http: HttpBox;
    opaque: HttpBox;
  };
  const space = defineFacts<object, Rs>({
    handles: {
      response: {
        http: [['body']],
      },
    },
  });

  // Pass a handle-bearing box through the declared `http` path first, then place the
  // exact same box under an undeclared `opaque` key in an outer stage.
  let sharedMetaVisits = 0;
  const metaProxy = new Proxy({ label: 'ok' }, {
    ownKeys(target) {
      sharedMetaVisits += 1;
      return Reflect.ownKeys(target);
    },
  });

  const inner = space.defineStage({
    name: 'inner',
    return: { provides: { http: required<HttpBox>() } },
    execute: async (_facts, scope) => ({
      http: {
        body: scope.createStream(async function* () { yield { ok: true, value: 'chunk' }; }),
        meta: metaProxy,
      },
    }),
  });

  const outer = space.defineStage({
    name: 'outer',
    through: {
      response: {
        needs: { http: required<HttpBox>() },
        provides: { opaque: required<HttpBox>() },
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      expect(Object.isFrozen(back.http)).toBe(true);
      expect(Object.isFrozen(back.http.meta)).toBe(true);
      const visitsBeforeReuse = sharedMetaVisits;
      expect(visitsBeforeReuse).toBeGreaterThanOrEqual(1);
      // Placing the already-frozen handle-bearing container under an undeclared key must fail.
      return { ...back, opaque: back.http };
    },
  });

  const entry = asEntry(space.compose('reused-handle-box', {
    entry: {},
    exit: { http: required<HttpBox>(), opaque: required<HttpBox>() },
    stages: [outer],
    ending: inner,
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  await expect(call).rejects.toThrow('contains an undeclared pipeline handle inside an opaque object');
  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('fails loudly in test mode when an undeclared handle is nested inside an opaque object, array, Map, Set, secret, or getter', async () => {
  type Rs = { box: unknown };
  const space = defineFacts<object, Rs>();

  const makeEntry = (build: (stream: ManagedStream<number, never>) => unknown) => asEntry(space.compose('undeclared', {
    entry: {},
    exit: { box: required<unknown>() },
    stages: [],
    ending: space.defineStage({
      name: 'emit',
      return: { provides: { box: required<unknown>() } },
      execute: async (_facts, scope) => {
        const stream = scope.createStream(async function* () { yield { ok: true, value: 1 }; });
        return { box: build(stream) };
      },
    }),
  }));

  const cases: readonly [string, (stream: ManagedStream<number, never>) => unknown][] = [
    ['opaque object', s => ({ nested: s })],
    ['array', s => [s]],
    ['Map value', s => new Map([['k', s]])],
    ['Set item', s => new Set([s])],
    ['Secret wrapper', s => secret(s)],
    ['own getter on opaque object', s => ({ get hidden() { return s; } })],
  ];

  for (const [_label, build] of cases) {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(makeEntry(build), {}, { services });
    await expect(call).rejects.toThrow('contains an undeclared pipeline handle inside an opaque object');
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // Own getter on a declared composite path is also rejected in test mode because
  // production custody scanning only reads own data properties.
  type DeclaredRs = { http: { readonly body: ManagedStream<number, never> } };
  const declaredSpace = defineFacts<object, DeclaredRs>({
    handles: { response: { http: [['body']] } },
  });
  const getterEntry = asEntry(declaredSpace.compose('getter-on-declared-path', {
    entry: {},
    exit: { http: required<{ readonly body: ManagedStream<number, never> }>() },
    stages: [],
    ending: declaredSpace.defineStage({
      name: 'emit-getter',
      return: { provides: { http: required<{ readonly body: ManagedStream<number, never> }>() } },
      execute: async (_facts, scope) => {
        const stream = scope.createStream(async function* () { yield { ok: true, value: 1 }; });
        return { http: { get body() { return stream; } } };
      },
    }),
  }));
  const { host, services, errors, settle } = hostFor({});
  const call = host.run(getterEntry, {}, { services });
  await expect(call).rejects.toThrow('contains an undeclared pipeline handle inside an opaque object');
  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('caches TEST_MODE once at module load, skips freezing in production, and discovers only top-level and declared composite handles without executing getters', async () => {
  const prevVitest = process.env.VITEST;

  // 1. Deleting process.env.VITEST AFTER this test module was loaded must NOT disable
  //    test-mode freezing on the already-initialized kernel module.
  delete process.env.VITEST;
  try {
    const cachedSpace = defineFacts<{ obj: { a: number } }, { obj: { a: number } }>();
    const cachedEntry = asEntry(cachedSpace.compose('cached-test-mode', {
      entry: { obj: required<{ a: number }>() },
      exit: { obj: required<{ a: number }>() },
      stages: [],
      ending: cachedSpace.defineStage({
        name: 'echo',
        request: { needs: { obj: required<{ a: number }>() } },
        return: { provides: { obj: required<{ a: number }>() } },
        execute: async ({ obj }) => ({ obj }),
      }),
    }));
    const { host, services } = hostFor({});
    const payload = { a: 1 };
    const call = host.run(cachedEntry, { obj: payload }, { services });
    const answer = await call;
    expect(Object.isFrozen(answer)).toBe(true);
    expect(Object.isFrozen(payload)).toBe(true);
    host.abort(call).discard();
    host.close();
  } finally {
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
  }

  // 2. Loading the kernel module with VITEST unset caches production mode permanently;
  //    re-enabling process.env.VITEST afterwards must NOT turn freezing back on.
  vi.resetModules();
  delete process.env.VITEST;
  try {
    const prod = await import('../src/index.ts');
    process.env.VITEST = 'true';

    interface HttpFact {
      readonly status: number;
      readonly body: Uint8Array | ManagedStream<Uint8Array, string> | null;
      readonly lazy?: string;
    }
    type HttpResult = Result<HttpFact, { readonly message: string }>;
    type BaseRs = { http: HttpFact | null };
    type ExtRs = {
      httpResult: HttpResult;
      opaque: { readonly nested: { readonly x: number }; readonly trap?: string };
      meta: Deferred<{ readonly done: number }>;
    };
    type TargetRs = {
      targetOutcome: { readonly kind: 'stream'; readonly stream: ManagedStream<string, never> } | { readonly kind: 'done' };
    };

    const base = prod.defineFacts<{ payload: { mutable: number } }, BaseRs>({
      handles: { response: { http: [['body']] } },
    });
    const ext = base.extend<object, ExtRs>({
      handles: { response: { httpResult: [['value', 'body']] } },
    });
    const targetSpace = prod.defineFacts<{ payload: { mutable: number } }, TargetRs>({
      handles: { response: { targetOutcome: [['stream']] } },
    });

    let getterCalls = 0;
    const makeTrapObject = () => {
      const obj: { readonly nested: { readonly x: number }; readonly trap?: string } = {
        nested: { x: 1 },
      };
      Object.defineProperty(obj, 'trap', {
        enumerable: true,
        get() {
          getterCalls += 1;
          throw new Error('getter must never run in production custody discovery');
        },
      });
      return obj;
    };
    const makeHttpWithGetter = (body: ManagedStream<Uint8Array, string>): HttpFact => {
      const http: HttpFact = { status: 200, body };
      Object.defineProperty(http, 'lazy', {
        enumerable: true,
        get() {
          getterCalls += 1;
          throw new Error('unrelated getter on composite object must not run in production');
        },
      });
      return http;
    };

    const payload = { mutable: 1 };
    const frameObj = new Uint8Array([9]);
    const deferredObj = { done: 3 };
    let httpBodyDrained = false;
    let httpResultDrained = false;
    let targetStreamDrained = false;

    const targetPipe = targetSpace.compose('target-pipe', {
      entry: { payload: prod.required<{ mutable: number }>() },
      exit: { targetOutcome: prod.required<TargetRs['targetOutcome']>() },
      stages: [],
      ending: targetSpace.defineStage({
        name: 'target-end',
        request: { needs: { payload: prod.required<{ mutable: number }>() } },
        return: { provides: { targetOutcome: prod.required<TargetRs['targetOutcome']>() } },
        execute: async (_facts, scope) => ({
          targetOutcome: {
            kind: 'stream',
            stream: scope.createStream(async function* () {
              yield { ok: true, value: 'from-target' };
              targetStreamDrained = true;
            }),
          },
        }),
      }),
    });

    const entry = prod.asEntry(ext.compose('prod-run', {
      entry: { payload: prod.required<{ mutable: number }>() },
      exit: {
        http: prod.required<HttpFact | null>(),
        httpResult: prod.required<HttpResult>(),
        opaque: prod.required<ExtRs['opaque']>(),
        meta: prod.required<Deferred<{ readonly done: number }>>(),
      },
      stages: [],
      ending: ext.defineStage({
        name: 'prod-end',
        request: { needs: { payload: prod.required<{ mutable: number }>() } },
        into: {
          peer: {
            target: targetSpace,
            response: {
              needs: { targetOutcome: prod.required<TargetRs['targetOutcome']>() },
              consumes: ['targetOutcome'],
              provides: {
                http: prod.required<HttpFact | null>(),
                httpResult: prod.required<HttpResult>(),
                opaque: prod.required<ExtRs['opaque']>(),
                meta: prod.required<Deferred<{ readonly done: number }>>(),
              },
            },
          },
        },
        return: {
          provides: {
            http: prod.required<HttpFact | null>(),
            httpResult: prod.required<HttpResult>(),
            opaque: prod.required<ExtRs['opaque']>(),
            meta: prod.required<Deferred<{ readonly done: number }>>(),
          },
        },
        execute: async (facts, scope) => {
          expect(Object.isFrozen(facts)).toBe(false);
          expect(Object.isFrozen(facts.payload)).toBe(false);
          const child = scope.into.peer(facts);
          await child;
          // Discard target's composite handle via cross-space target handles spec.
          scope.abort(child).discard();
          const result: HttpResult = {
            ok: true,
            value: {
              status: 200,
              body: scope.createStream<Uint8Array, string>(async function* () {
                yield { ok: true, value: new Uint8Array([7]) };
                httpResultDrained = true;
              }),
            },
          };
          return {
            http: makeHttpWithGetter(scope.createStream<Uint8Array, string>(async function* () {
              yield { ok: true, value: frameObj };
              httpBodyDrained = true;
            })),
            httpResult: result,
            opaque: makeTrapObject(),
            meta: scope.createDeferred(async () => deferredObj),
          };
        },
      }),
      targets: { peer: targetPipe },
    }));

    const controller = new AbortController();
    const background: Promise<unknown>[] = [];
    const errors: unknown[] = [];
    const host = prod.createHostScope({
      signal: controller.signal,
      waitUntil: work => { background.push(work.catch(e => { errors.push(e); })); },
    });

    const call = host.run(entry, { payload }, { services: {} });
    const answer = await call;
    expect(Object.isFrozen(answer)).toBe(false);
    expect(Object.isFrozen(answer.opaque)).toBe(false);
    expect(getterCalls).toBe(0);

    // Declared composite handles were transferred into host custody and are readable/discardable.
    const cursor = host.read(answer.http!.body as ManagedStream<Uint8Array, string>);
    const first = await cursor.next();
    expect(first.done).toBe(false);
    expect(Object.isFrozen(first.value)).toBe(false);
    expect(await host.read(answer.meta)).toBe(deferredObj);
    expect(Object.isFrozen(deferredObj)).toBe(false);

    host.abort(call).discard();
    host.close();
    await Promise.all(background);
    expect(httpBodyDrained).toBe(true);
    expect(httpResultDrained).toBe(true);
    expect(targetStreamDrained).toBe(true);
    expect(getterCalls).toBe(0);
    expect(errors).toEqual([]);
  } finally {
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
    vi.resetModules();
  }
});

it('preserves Secret marking through map and exposes plaintext only through revealSecret', () => {
  const value = secret('private credential');
  const derived = value.map(credential => ({ header: `Bearer ${credential}` }));
  expect(Object.keys(value)).toEqual([]);
  expect(Object.keys(derived)).toEqual([]);
  expect(JSON.stringify(derived)).toBe('"[secret]"');
  expect(String(derived)).toBe('[secret]');
  expect(inspect(derived)).toBe('[secret]');
  expect(revealSecret(derived)).toEqual({ header: 'Bearer private credential' });
  expect(revealSecret(secret(undefined))).toBeUndefined();
  expect(() => revealSecret({} as Secret<string>)).toThrow('Expected a pipeline secret');
});

it('rejects non-plain fact dictionaries, symbol keys, accessor properties, and malformed defineFacts handle options', async () => {
  const space = defineFacts<{ value: number }, { value: number }>();
  const entry = asEntry(space.compose('strict-facts', {
    entry: { value: required<number>() },
    exit: { value: required<number>() },
    stages: [],
    ending: space.defineStage({
      name: 'echo',
      request: { needs: { value: required<number>() } },
      return: { provides: { value: required<number>() } },
      execute: async ({ value }) => ({ value }),
    }),
  }));

  const { host, services } = hostFor({});
  class CustomFacts { value = 1; }
  expect(() => host.run(entry, null as never, { services })).toThrow('plain fact dictionary');
  expect(() => host.run(entry, [] as never, { services })).toThrow('plain fact dictionary');
  expect(() => host.run(entry, new CustomFacts() as never, { services })).toThrow('plain fact dictionary');
  expect(() => host.run(entry, { value: 1, [Symbol('k')]: 2 } as never, { services })).toThrow('symbol keys');
  expect(() => host.run(entry, { get value() { return 1; } } as never, { services })).toThrow('accessor property "value"');
  host.close();

  expect(() => defineFacts({ unknownOpt: 1 } as never)).toThrow('unknown key "unknownOpt"');
  expect(() => defineFacts({ handles: { bogus: {} } } as never)).toThrow('unknown direction "bogus"');
  expect(() => defineFacts({ handles: { response: { http: [] } } } as never)).toThrow('non-empty array of handle paths');
  expect(() => defineFacts({ handles: { response: { http: [[]] } } } as never)).toThrow('empty handle path');
  expect(() => defineFacts({ handles: { response: { http: [['']] } } } as never)).toThrow('invalid path segment');
  expect(() => defineFacts({ handles: { response: { [Symbol('s')]: [['a']] } } } as never)).toThrow('symbol keys');
  expect(() => defineFacts({ handles: { response: { get http() { return [['body']]; } } } } as never)).toThrow('accessor property "http"');

  const optSpace = defineFacts<{ opt: string }, { opt: string }>();
  const optEntry = asEntry(optSpace.compose('opt-check', {
    entry: { opt: optional<string>() },
    exit: { opt: optional<string>() },
    stages: [],
    ending: optSpace.defineStage({
      name: 'opt-end',
      request: { needs: { opt: optional<string>() } },
      return: { provides: { opt: optional<string>() } },
      execute: async ({ opt }) => (opt !== undefined ? { opt } : {}),
    }),
  }));
  const h2 = hostFor({});
  const c2 = h2.host.run(optEntry, {}, { services: h2.services });
  expect(await c2).toEqual({});
  h2.host.abort(c2).discard();
  h2.host.close();
});
