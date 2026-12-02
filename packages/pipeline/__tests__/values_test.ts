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
        http: { body: true },
      },
    },
  });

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
      expect(sharedMetaVisits).toBeGreaterThanOrEqual(1);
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

  type DeclaredRs = { http: { readonly body: ManagedStream<number, never> } };
  const declaredSpace = defineFacts<object, DeclaredRs>({
    handles: { response: { http: { body: true } } },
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
  try {
    // 1. Dynamically toggling VITEST after module load must NOT disable freezing in this loaded module.
    process.env.VITEST = 'false';
    const loadedSpace = defineFacts<{ payload: { a: number } }, { out: { b: number } }>();
    const loadedEntry = asEntry(loadedSpace.compose('cached-test-mode', {
      entry: { payload: required<{ a: number }>() },
      exit: { out: required<{ b: number }>() },
      stages: [],
      ending: loadedSpace.defineStage({
        name: 'echo',
        request: { needs: { payload: required<{ a: number }>() } },
        return: { provides: { out: required<{ b: number }>() } },
        execute: async ({ payload }) => {
          expect(Object.isFrozen(payload)).toBe(true);
          return { out: { b: payload.a } };
        },
      }),
    }));
    const hLoaded = hostFor({});
    const loadedCall = hLoaded.host.run(loadedEntry, { payload: { a: 7 } }, { services: hLoaded.services });
    const loadedAnswer = await loadedCall;
    expect(Object.isFrozen(loadedAnswer.out)).toBe(true);
    hLoaded.host.abort(loadedCall).discard();
    hLoaded.host.close();

    // 2. Fresh module import with VITEST !== 'true' runs in production mode:
    //    skips deep-freezing, never invokes getters on opaque objects, and tracks
    //    handles only at top-level and declared composite nested boolean-tree paths.
    vi.resetModules();
    const prod = await import('../src/index.ts');

    interface HttpResp {
      readonly status: number;
      readonly body: ManagedStream<string, never> | null;
    }
    type HttpResult = Result<HttpResp, { readonly code: string }>;
    interface OpaqueWithGetter {
      readonly tag: string;
      readonly trap: string;
    }

    let getterCalls = 0;
    const opaque: OpaqueWithGetter = {
      tag: 'opaque',
      get trap() {
        getterCalls += 1;
        return 'should-not-run';
      },
    };

    const prodSpace = prod.defineFacts<
      {
        readonly reqBox: { readonly stream: ManagedStream<number, never> };
        readonly opaque: OpaqueWithGetter;
      },
      {
        readonly http: HttpResp;
        readonly 'http.result': HttpResult;
        readonly meta: Deferred<number>;
        readonly opaque: OpaqueWithGetter;
      }
    >({
      handles: {
        request: { reqBox: { stream: true } },
        response: {
          http: { body: true },
          'http.result': { value: { body: true } },
        },
      },
    });

    let drainedHttp = false;
    let drainedResult = false;
    let drainedReq = false;

    const prodEntry = prod.asEntry(prodSpace.compose('prod-o1-custody', {
      entry: {
        reqBox: prod.required<{ readonly stream: ManagedStream<number, never> }>(),
        opaque: prod.required<OpaqueWithGetter>(),
      },
      exit: {
        http: prod.required<HttpResp>(),
        'http.result': prod.required<HttpResult>(),
        meta: prod.required<Deferred<number>>(),
        opaque: prod.required<OpaqueWithGetter>(),
      },
      stages: [
        prodSpace.defineStage({
          name: 'pass-through',
          through: {
            request: { needs: { opaque: prod.required<OpaqueWithGetter>() } },
            response: { needs: { opaque: prod.required<OpaqueWithGetter>() } },
          },
          execute: async (facts, scope) => {
            expect(Object.isFrozen(facts)).toBe(false);
            expect(Object.isFrozen(facts.opaque)).toBe(false);
            return await scope.next(facts);
          },
        }),
      ],
      ending: prodSpace.defineStage({
        name: 'emit-prod',
        request: {
          needs: {
            reqBox: prod.required<{ readonly stream: ManagedStream<number, never> }>(),
            opaque: prod.required<OpaqueWithGetter>(),
          },
        },
        return: {
          provides: {
            http: prod.required<HttpResp>(),
            'http.result': prod.required<HttpResult>(),
            meta: prod.required<Deferred<number>>(),
            opaque: prod.required<OpaqueWithGetter>(),
          },
        },
        execute: async ({ reqBox, opaque: op }, scope) => {
          scope.discard(reqBox.stream);
          return {
            http: {
              status: 200,
              body: scope.createStream<string>(async function* () {
                yield { ok: true, value: 'http-chunk' };
                drainedHttp = true;
              }),
            },
            'http.result': {
              ok: true,
              value: {
                status: 200,
                body: scope.createStream<string>(async function* () {
                  yield { ok: true, value: 'result-chunk' };
                  drainedResult = true;
                }),
              },
            },
            meta: scope.createDeferred(async () => 99),
            opaque: op,
          };
        },
      }),
    }));

    const prodSubEntry = prod.asEntry(prodSpace.compose('prod-req-provider', {
      entry: { opaque: prod.required<OpaqueWithGetter>() },
      exit: { opaque: prod.required<OpaqueWithGetter>() },
      stages: [],
      ending: prodSpace.defineStage({
        name: 'caller',
        request: { needs: { opaque: prod.required<OpaqueWithGetter>() } },
        return: { provides: { opaque: prod.required<OpaqueWithGetter>() } },
        execute: async ({ opaque: op }, scope) => {
          const reqStream = scope.createStream<number>(async function* () {
            yield { ok: true, value: 1 };
            drainedReq = true;
          });
          const subCall = scope.run(prodEntry, { reqBox: { stream: reqStream }, opaque: op }, { services: {} });
          const subAnswer = await subCall;
          expect(Object.isFrozen(subAnswer)).toBe(false);
          expect(Object.isFrozen(subAnswer.http)).toBe(false);
          expect(await scope.read(subAnswer.meta)).toBe(99);
          scope.abort(subCall).discard();
          return { opaque: subAnswer.opaque };
        },
      }),
    }));

    const controller = new AbortController();
    const background: Promise<unknown>[] = [];
    const errors: unknown[] = [];
    const prodHost = prod.createHostScope({
      signal: controller.signal,
      waitUntil: work => {
        background.push(work.catch(error => {
          errors.push(error);
        }));
      },
    });

    const call = prodHost.run(prodSubEntry, { opaque }, { services: {} });
    const answer = await call;
    expect(answer.opaque).toBe(opaque);
    expect(Object.isFrozen(answer)).toBe(false);
    expect(getterCalls).toBe(0);
    prodHost.abort(call).discard();
    prodHost.close();
    await Promise.all(background);
    expect(errors).toEqual([]);
    expect(drainedReq).toBe(true);
    expect(drainedHttp).toBe(true);
    expect(drainedResult).toBe(true);
    expect(getterCalls).toBe(0);

    // 3. Even if an object on a declared composite path defines a getter, production custody
    //    scanning only inspects own data descriptors and never executes the getter.
    let declaredGetterCalls = 0;
    const getterHost = prod.createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
    });
    const getterProdSpace = prod.defineFacts<object, { http: { readonly body: ManagedStream<string, never> | null } }>({
      handles: { response: { http: { body: true } } },
    });
    const getterProdEntry = prod.asEntry(getterProdSpace.compose('prod-declared-getter', {
      entry: {},
      exit: { http: prod.required<{ readonly body: ManagedStream<string, never> | null }>() },
      stages: [],
      ending: getterProdSpace.defineStage({
        name: 'emit-declared-getter',
        return: { provides: { http: prod.required<{ readonly body: ManagedStream<string, never> | null }>() } },
        execute: async () => ({
          http: {
            get body() {
              declaredGetterCalls += 1;
              return null;
            },
          },
        }),
      }),
    }));
    const gCall = getterHost.run(getterProdEntry, {}, { services: {} });
    await gCall;
    expect(declaredGetterCalls).toBe(0);
    getterHost.abort(gCall).discard();
    getterHost.close();
  } finally {
    process.env.VITEST = prevVitest;
    vi.resetModules();
  }
});

it('preserves Secret marking through map and exposes plaintext only through revealSecret', () => {
  const token = secret('sk-live-1234');
  const header = token.map(value => `Bearer ${value}`);
  expect(revealSecret(header)).toBe('Bearer sk-live-1234');
  expect(JSON.stringify({ header })).toBe('{"header":"[secret]"}');
  expect(String(header)).toBe('[secret]');
  expect(`${header}`).toBe('[secret]');
  expect(inspect(header)).toBe('[secret]');
  expect(() => revealSecret({} as Secret<string>)).toThrow('Expected a pipeline secret');
  expect(Object.isFrozen(token)).toBe(true);
  expect(Object.isFrozen(header)).toBe(true);
});

it('rejects non-plain fact dictionaries, symbol keys, accessor properties, and malformed defineFacts nested boolean-tree options', async () => {
  type Rq = { a: string };
  type Rs = { ok: boolean };
  const space = defineFacts<Rq, Rs>();
  const entry = asEntry(space.compose('plain-check', {
    entry: { a: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'end',
      request: { needs: { a: required<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  }));

  const { host, services } = hostFor({});
  expect(() => host.run(entry, null as never, { services })).toThrow('plain fact dictionary');
  expect(() => host.run(entry, [] as never, { services })).toThrow('plain fact dictionary');
  expect(() => host.run(entry, new (class Box { a = 'x'; })() as never, { services })).toThrow('plain fact dictionary');
  expect(() => host.run(entry, { a: 'x', [Symbol('s')]: 1 } as never, { services })).toThrow('symbol keys');
  expect(() => host.run(entry, { get a() { return 'x'; } } as never, { services })).toThrow('accessor property "a"');
  host.close();

  // Null-prototype fact dictionaries are accepted.
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { a: 'ok' }) as Rq;
  const h2 = hostFor({});
  const call = h2.host.run(entry, nullProto, { services: h2.services });
  expect(await call).toEqual({ ok: true });
  h2.host.abort(call).discard();
  h2.host.close();

  // Malformed defineFacts nested boolean-tree options are rejected cleanly.
  expect(() => defineFacts<Rq, Rs>({ bogus: {} } as never)).toThrow('unknown key "bogus"');
  expect(() => defineFacts<Rq, Rs>({ handles: { bogus: {} } } as never)).toThrow('unknown direction "bogus"');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { '': { body: true } } } } as never)).toThrow('empty fact key');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: {} } } } as never)).toThrow('non-empty handle tree');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: true } } } as never)).toThrow('non-empty handle tree');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: [['body']] } } } as never)).toThrow('non-empty handle tree');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: { body: false } } } } as never)).toThrow('must be true or a nested handle tree');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: { body: undefined } } } } as never)).toThrow('must be true or a nested handle tree');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: { '': true } } } } as never)).toThrow('empty path segment');
  expect(() => defineFacts<Rq, Rs>({ handles: { response: { ok: { nested: {} } } } } as never)).toThrow('non-empty handle tree');

  // Conflicting leaf vs nested tree across .extend() is rejected.
  const baseWithLeaf = defineFacts<object, { box: { a: ManagedStream<number, never> } }>({
    handles: { response: { box: { a: true } } },
  });
  expect(() => baseWithLeaf.extend({ handles: { response: { box: { a: { deep: true } } } } } as never))
    .toThrow('conflicts between a leaf handle and a nested handle tree');

  // Invalid key declarations on stages/compose.
  expect(() => space.defineStage({
    name: 'bad-slot',
    request: { needs: { a: {} } } as never,
    return: { provides: { ok: optional<boolean>() } },
    execute: async () => ({ ok: true }),
  })).toThrow('must use required<T>() or optional<T>()');
});
