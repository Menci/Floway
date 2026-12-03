import { expect, it, vi } from 'vitest';

import { flushMacrotask, hostFor } from './run-fixture.ts';
import { asEntry, createHostScope, defineFacts, optional, required } from '../src/index.ts';
import type { Deferred, ManagedStream } from '../src/index.ts';

it('validates checkEntry before transferring caller handle custody on both host.run and scope.run', async () => {
  type Rq = { stream: ManagedStream<number, never>; extra?: string };
  type Rs = { ok: boolean };
  const space = defineFacts<Rq, Rs>();

  const targetEntry = asEntry(space.compose('strict-entry', {
    entry: { stream: required<ManagedStream<number, never>>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'consume-stream',
      request: { needs: { stream: required<ManagedStream<number, never>>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ stream }, scope) => {
        scope.discard(stream);
        return { ok: true };
      },
    }),
  }));

  const makeHostStreamEntry = asEntry(defineFacts<object, { stream: ManagedStream<number, never> }>().compose('make-stream', {
    entry: {},
    exit: { stream: required<ManagedStream<number, never>>() },
    stages: [],
    ending: defineFacts<object, { stream: ManagedStream<number, never> }>().defineStage({
      name: 'make',
      return: { provides: { stream: required<ManagedStream<number, never>>() } },
      execute: async (_facts, scope) => ({
        stream: scope.createStream<number>(async function* () { yield { ok: true, value: 1 }; }),
      }),
    }),
  }));

  {
    const { host, services, errors, settle } = hostFor({});
    const producerCall = host.run(makeHostStreamEntry, {}, { services });
    const { stream } = await producerCall;
    expect(() => host.run(targetEntry, { stream, extra: 'undeclared' } as never, { services }))
      .toThrow('received undeclared "extra"');
    const cursor = host.read(stream);
    expect((await cursor.next()).value).toEqual({ ok: true, value: 1 });
    expect((await cursor.next()).done).toBe(true);
    host.abort(producerCall).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  {
    const callerSpace = defineFacts<object, { ok: boolean }>();
    const callerEntry = asEntry(callerSpace.compose('caller-sub-check-entry', {
      entry: {},
      exit: { ok: required<boolean>() },
      stages: [],
      ending: callerSpace.defineStage({
        name: 'caller-end',
        return: { provides: { ok: required<boolean>() } },
        execute: async (_facts, scope) => {
          const stream = scope.createStream<number>(async function* () { yield { ok: true, value: 7 }; });
          expect(() => scope.run(targetEntry, { stream, extra: 'bad' } as never, { services: {} }))
            .toThrow('received undeclared "extra"');
          const cursor = scope.read(stream);
          expect((await cursor.next()).value).toEqual({ ok: true, value: 7 });
          expect((await cursor.next()).done).toBe(true);
          return { ok: true };
        },
      }),
    }));

    const { host, services, errors, settle } = hostFor({});
    const call = host.run(callerEntry, {}, { services });
    expect(await call).toEqual({ ok: true });
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }
});

it('handles concurrent cursor.next() hitting native done without racing into a custody error', async () => {
  const space = defineFacts<object, { stream: ManagedStream<number, never> }>();
  const gate = Promise.withResolvers<void>();
  const entry = asEntry(space.compose('concurrent-next', {
    entry: {},
    exit: { stream: required<ManagedStream<number, never>>() },
    stages: [],
    ending: space.defineStage({
      name: 'emit',
      return: { provides: { stream: required<ManagedStream<number, never>>() } },
      execute: async (_facts, scope) => ({
        stream: scope.createStream<number>(async function* () {
          await gate.promise;
          yield { ok: true, value: 1 };
        }),
      }),
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  const { stream } = await call;
  const cursor = host.read(stream);

  const r1 = cursor.next();
  const r2 = cursor.next();
  const r3 = cursor.next();
  gate.resolve();

  expect(await r1).toEqual({ done: false, value: { ok: true, value: 1 } });
  expect(await r2).toEqual({ done: true, value: undefined });
  expect(await r3).toEqual({ done: true, value: undefined });

  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('surfaces unawaited Deferred.read() rejections and handles custom and throwing thenables safely', async () => {
  const boom = new Error('deferred read failure');
  const space = defineFacts<{ mode: 'reject' | 'custom-thenable' | 'bad-factory' | 'throwing-thenable' }, { def: Deferred<number> }>();
  const entry = asEntry(space.compose('deferred-edge-cases', {
    entry: { mode: required<'reject' | 'custom-thenable' | 'bad-factory' | 'throwing-thenable'>() },
    exit: { def: required<Deferred<number>>() },
    stages: [],
    ending: space.defineStage({
      name: 'deferred-end',
      request: { needs: { mode: required<'reject' | 'custom-thenable' | 'bad-factory' | 'throwing-thenable'>() } },
      return: { provides: { def: required<Deferred<number>>() } },
      execute: async ({ mode }, scope) => {
        if (mode === 'bad-factory') {
          return { def: scope.createDeferred((() => 123) as never) };
        }
        if (mode === 'custom-thenable') {
          const thenable = {
            then(onFulfilled: (v: number) => void) {
              queueMicrotask(() => { onFulfilled(42); });
            },
          };
          return { def: scope.createDeferred((() => thenable) as never) };
        }
        if (mode === 'throwing-thenable') {
          const thenable = {
            then() { throw new Error('then threw'); },
          };
          return { def: scope.createDeferred((() => thenable) as never) };
        }
        return {
          def: scope.createDeferred<number>(async () => {
            await flushMacrotask();
            throw boom;
          }),
        };
      },
    }),
  }));

  {
    const { host, services } = hostFor({});
    const call = host.run(entry, { mode: 'custom-thenable' }, { services });
    const { def } = await call;
    expect(await host.read(def)).toBe(42);
    host.abort(call).discard();
    host.close();
  }

  {
    const { host, services } = hostFor({});
    const call = host.run(entry, { mode: 'bad-factory' }, { services });
    await expect(call).rejects.toThrow('must return a Promise');
    host.abort(call).discard();
    host.close();
  }

  {
    const { host, services } = hostFor({});
    const call = host.run(entry, { mode: 'throwing-thenable' }, { services });
    const { def } = await call;
    await expect(host.read(def)).rejects.toThrow('then threw');
    host.abort(call).discard();
    host.close();
  }

  {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    try {
      const { host, services, errors, settle } = hostFor({});
      const call = host.run(entry, { mode: 'reject' }, { services });
      const { def } = await call;
      void host.read(def);
      await flushMacrotask();
      await flushMacrotask();
      expect(unhandled).toContain(boom);
      host.abort(call).discard();
      host.close();
      await settle();
      expect(errors).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }
});

it('rejects calling execute scope methods after exit, invalid abort/discard keys, and invalid createHostScope options', async () => {
  expect(() => createHostScope(null as never)).toThrow('createHostScope requires { signal, waitUntil }');
  expect(() => createHostScope({ signal: {} as AbortSignal, waitUntil: () => {} })).toThrow('AbortSignal');
  expect(() => createHostScope({ signal: new AbortController().signal, waitUntil: null as never })).toThrow('waitUntil');

  const space = defineFacts<object, { ok: boolean }>();
  let leakedNext: ((facts: object) => Promise<object>) | undefined;
  let leakedDetach: ((worker: () => Promise<void>) => void) | undefined;

  const entry = asEntry(space.compose('scope-exit-checks', {
    entry: {},
    exit: { ok: required<boolean>() },
    stages: [
      space.defineStage({
        name: 'outer',
        through: {},
        execute: async (facts, scope) => {
          leakedNext = scope.next;
          leakedDetach = scope.detach;
          expect(() => scope.abort(Promise.resolve())).toThrow('original promise');
          expect(() => scope.discard(Promise.resolve())).toThrow('pipeline handle or the original promise');
          expect(() => scope.discard({} as never)).toThrow('pipeline handle or the original promise');
          expect(() => scope.read({} as never)).toThrow('Expected a pipeline stream or deferred handle');
          expect(() => scope.detach(123 as never)).toThrow('detach worker must be a function');
          return await scope.next(facts);
        },
      }),
    ],
    ending: space.defineStage({
      name: 'end',
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  }));

  const { host, services } = hostFor({});
  const call = host.run(entry, {}, { services });
  expect(await call).toEqual({ ok: true });
  expect(() => leakedNext!({})).toThrow('Stage "outer" scope has exited');
  expect(() => leakedDetach!(async () => {})).toThrow('Stage "outer" scope has exited');

  host.abort(call).discard();
  host.close();
  expect(() => host.close()).not.toThrow();
  expect(() => host.run(entry, {}, { services })).toThrow('HostScope has exited');
});

it('rejects non-Result stream frames, non-AsyncGenerator stream factories, and invalid wrapper handles', async () => {
  const space = defineFacts<{ mode: 'bad-gen' | 'bad-frame' | 'bad-wrap-stream' | 'bad-wrap-def' }, { stream: ManagedStream<number, never>; def: Deferred<number> }>();
  const entry = asEntry(space.compose('stream-validation', {
    entry: { mode: required<'bad-gen' | 'bad-frame' | 'bad-wrap-stream' | 'bad-wrap-def'>() },
    exit: { stream: optional<ManagedStream<number, never>>(), def: optional<Deferred<number>>() },
    stages: [],
    ending: space.defineStage({
      name: 'validate',
      request: { needs: { mode: required<'bad-gen' | 'bad-frame' | 'bad-wrap-stream' | 'bad-wrap-def'>() } },
      return: { provides: { stream: optional<ManagedStream<number, never>>(), def: optional<Deferred<number>>() } },
      execute: async ({ mode }, scope) => {
        if (mode === 'bad-gen') {
          return { stream: scope.createStream((() => ({})) as never) };
        }
        if (mode === 'bad-frame') {
          return {
            stream: scope.createStream((async function* () {
              yield 'not-a-result' as never;
            }) as never),
          };
        }
        if (mode === 'bad-wrap-stream') {
          const def = scope.createDeferred(async () => 1);
          return { stream: scope.wrapStream(def as never, (async function* () {}) as never) };
        }
        const stream = scope.createStream<number>(async function* () { yield { ok: true, value: 1 }; });
        return { def: scope.wrapDeferred(stream as never, async () => 1) };
      },
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const c1 = host.run(entry, { mode: 'bad-gen' }, { services });
  await expect(c1).rejects.toThrow('AsyncGenerator');
  host.abort(c1).discard();

  const c2 = host.run(entry, { mode: 'bad-frame' }, { services });
  const a2 = await c2;
  const cur2 = host.read(a2.stream!);
  await expect(cur2.next()).rejects.toThrow('non-Result frame');
  host.abort(c2).discard();

  const c3 = host.run(entry, { mode: 'bad-wrap-stream' }, { services });
  await expect(c3).rejects.toThrow('Expected a pipeline stream handle');
  host.abort(c3).discard();

  const c4 = host.run(entry, { mode: 'bad-wrap-def' }, { services });
  await expect(c4).rejects.toThrow('Expected a pipeline deferred handle');
  host.abort(c4).discard();

  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('preserves custody of unconsumed caller-side composite request handles across cross-space into in both test and production mode', async () => {
  const runScenario = async (mod: typeof import('../src/index.ts')) => {
    interface CallerBox { readonly body: ManagedStream<string, never> }
    interface BetaOutBox { readonly stream: ManagedStream<string, never> }
    type AlphaRq = { payload: string; callerBox: CallerBox };
    type AlphaRs = { outcome: string; betaOut: BetaOutBox };
    type BetaRq = { payload: number };
    type BetaRs = { outcome: number; betaOut: BetaOutBox };

    const alpha = mod.defineFacts<AlphaRq, AlphaRs>({
      handles: {
        request: { callerBox: { body: true } },
      },
    });
    const beta = mod.defineFacts<BetaRq, BetaRs>({
      handles: {
        response: { betaOut: { stream: true } },
      },
    });

    let callerReqRead = '';
    let betaOutDrained = false;

    const alphaReceiver = alpha.compose('alpha-receiver', {
      entry: { payload: mod.required<string>(), callerBox: mod.optional<CallerBox>() },
      exit: { outcome: mod.required<string>() },
      stages: [],
      ending: alpha.defineStage({
        name: 'alpha-consume-req-box',
        request: { needs: { payload: mod.required<string>(), callerBox: mod.optional<CallerBox>() } },
        return: { provides: { outcome: mod.required<string>() } },
        execute: async ({ payload, callerBox }, scope) => {
          if (callerBox) {
            for await (const frame of scope.read(callerBox.body)) {
              if (frame.ok) callerReqRead += frame.value;
            }
          }
          return { outcome: `${payload}:${callerReqRead}` };
        },
      }),
    });

    const betaPipeline = beta.compose('beta-middle', {
      entry: { payload: mod.required<number>() },
      exit: { outcome: mod.required<number>(), betaOut: mod.required<BetaOutBox>() },
      stages: [
        // A through stage inside beta forwards unconsumed callerBox down via scope.next
        // and attaches a beta-space composite response handle `betaOut` on the return path.
        beta.defineStage({
          name: 'beta-passthrough',
          through: {
            request: { needs: { payload: mod.required<number>() } },
            response: { provides: { betaOut: mod.required<BetaOutBox>() } },
          },
          execute: async (facts, scope) => {
            const back = await scope.next(facts);
            return {
              ...back,
              betaOut: {
                stream: scope.createStream<string>(async function* () {
                  yield { ok: true, value: 'beta-tail' };
                  betaOutDrained = true;
                }),
              },
            };
          },
        }),
      ],
      ending: beta.defineStage({
        name: 'beta-to-alpha',
        request: { needs: { payload: mod.required<number>() } },
        into: {
          back: {
            target: alpha,
            request: { provides: { payload: mod.required<string>() } },
            response: {
              needs: { outcome: mod.required<string>() },
              provides: { outcome: mod.required<number>() },
            },
          },
        },
        execute: async (facts, scope) => {
          const back = await scope.into.back({ ...facts, payload: `n=${facts.payload}` });
          return { ...back, outcome: back.outcome.length };
        },
      }),
      targets: { back: alphaReceiver },
    });

    const rootEntry = mod.asEntry(alpha.compose('alpha-root', {
      entry: { payload: mod.required<string>() },
      exit: { outcome: mod.required<string>() },
      stages: [
        alpha.defineStage({
          name: 'attach-caller-box',
          through: {
            request: {
              needs: { payload: mod.required<string>() },
              provides: { callerBox: mod.required<CallerBox>() },
            },
            response: {
              needs: { betaOut: mod.required<BetaOutBox>() },
              consumes: ['betaOut'],
            },
          },
          execute: async (facts, scope) => {
            const body = scope.createStream<string>(async function* () {
              yield { ok: true, value: 'from-alpha' };
            });
            const back = await scope.next({ ...facts, callerBox: { body } });
            scope.discard(back.betaOut.stream);
            const { betaOut: _, ...rest } = back;
            return rest;
          },
        }),
      ],
      ending: alpha.defineStage({
        name: 'alpha-to-beta',
        request: { needs: { payload: mod.required<string>() } },
        into: {
          toBeta: {
            target: beta,
            request: { provides: { payload: mod.required<number>() } },
            response: {
              needs: { outcome: mod.required<number>() },
              provides: { outcome: mod.required<string>() },
            },
          },
        },
        execute: async (facts, scope) => {
          const back = await scope.into.toBeta({ ...facts, payload: facts.payload.length });
          return { ...back, outcome: `len=${back.outcome}` };
        },
      }),
      targets: { toBeta: betaPipeline },
    }));

    const controller = new AbortController();
    const background: Promise<unknown>[] = [];
    const errors: unknown[] = [];
    const host = mod.createHostScope({
      signal: controller.signal,
      waitUntil: work => {
        background.push(work.catch(error => { errors.push(error); }));
      },
    });
    const call = host.run(rootEntry, { payload: 'hello' }, { services: {} });
    expect(await call).toEqual({ outcome: 'len=14' });
    host.abort(call).discard();
    host.close();
    await Promise.all(background);
    expect(errors).toEqual([]);
    expect(callerReqRead).toBe('from-alpha');
    expect(betaOutDrained).toBe(true);
  };

  // Test mode (VITEST === 'true'): must NOT throw undeclared handle error.
  await runScenario(await import('../src/index.ts'));

  // Production mode (VITEST !== 'true'): must NOT throw custody leak error.
  const prevVitest = process.env.VITEST;
  try {
    process.env.VITEST = 'false';
    vi.resetModules();
    await runScenario(await import('../src/index.ts'));
  } finally {
    process.env.VITEST = prevVitest;
    vi.resetModules();
  }
});

it('forwards child panics to waitUntil after already-rejected or pending Promise.race([child.then(x => x), timer]) and pending Promise.race([child, timer]) followed by abort(child).discard()', async () => {
  type Mode = 'race-then-already-rejected' | 'race-then-pending' | 'race-direct-pending' | 'await-then-discard';
  type Rq = { mode: Mode };
  type Rs = { ok: boolean };
  const space = defineFacts<Rq, Rs>();
  const gate = Promise.withResolvers<void>();
  const thenAlreadyBoom = new Error('race-then already-rejected panic');
  const thenPendingBoom = new Error('race-then pending panic');
  const directPendingBoom = new Error('race-direct pending panic');
  const awaitedBoom = new Error('awaited panic');

  const entry = asEntry(space.compose('tracked-promise-race', {
    entry: { mode: required<Mode>() },
    exit: { ok: required<boolean>() },
    stages: [
      space.defineStage({
        name: 'racer',
        through: { request: { needs: { mode: required<Mode>() } } },
        return: { provides: { ok: required<boolean>() } },
        execute: async (facts, scope) => {
          const child = scope.next(facts);
          if (facts.mode === 'race-then-already-rejected') {
            await flushMacrotask();
            const winner = await Promise.race([child.then(x => x), Promise.resolve('timeout')]);
            expect(winner).toBe('timeout');
            scope.abort(child).discard();
            return { ok: true };
          }
          if (facts.mode === 'race-then-pending') {
            const winner = await Promise.race([child.then(x => x), Promise.resolve('timeout')]);
            expect(winner).toBe('timeout');
            scope.abort(child).discard();
            return { ok: true };
          }
          if (facts.mode === 'race-direct-pending') {
            const winner = await Promise.race([child, Promise.resolve('timeout')]);
            expect(winner).toBe('timeout');
            scope.abort(child).discard();
            return { ok: true };
          }
          return await child;
        },
      }),
    ],
    ending: space.defineStage({
      name: 'boom-end',
      request: { needs: { mode: required<Mode>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ mode }) => {
        if (mode === 'race-then-already-rejected') throw thenAlreadyBoom;
        if (mode === 'race-then-pending') {
          await gate.promise;
          throw thenPendingBoom;
        }
        if (mode === 'race-direct-pending') {
          await gate.promise;
          throw directPendingBoom;
        }
        throw awaitedBoom;
      },
    }),
  }));

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    // 1. Promise.race([child.then(x => x), timer]) with already-rejected child -> panic reaches waitUntil.
    {
      const { host, services, errors, settle } = hostFor({});
      const call = host.run(entry, { mode: 'race-then-already-rejected' }, { services });
      expect(await call).toEqual({ ok: true });
      host.abort(call).discard();
      host.close();
      await settle();
      expect(errors).toEqual([thenAlreadyBoom]);
    }

    // 2. Promise.race([child.then(x => x), timer]) AND Promise.race([child, timer]) with pending child -> panics reach waitUntil.
    {
      const { host, services, errors, settle } = hostFor({});
      const c1 = host.run(entry, { mode: 'race-then-pending' }, { services });
      const c2 = host.run(entry, { mode: 'race-direct-pending' }, { services });
      expect(await c1).toEqual({ ok: true });
      expect(await c2).toEqual({ ok: true });
      gate.resolve();
      host.abort(c1).discard();
      host.abort(c2).discard();
      host.close();
      await settle();
      expect(errors).toContain(thenPendingBoom);
      expect(errors).toContain(directPendingBoom);
      expect(errors).toHaveLength(2);
    }

    // 3. Direct await catching rejection before host.abort(call).discard() does NOT double-report to waitUntil.
    {
      const { host, services, errors, settle } = hostFor({});
      const call = host.run(entry, { mode: 'await-then-discard' }, { services });
      await expect(call).rejects.toBe(awaitedBoom);
      host.abort(call).discard();
      host.close();
      await settle();
      expect(errors).toEqual([]);
    }

    await flushMacrotask();
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

it('gives return-only stage producers strict ProducerScope without next or into', async () => {
  const space = defineFacts<
    { payload: { readonly big: string } },
    { stream: ManagedStream<string, never>; def: Deferred<string> }
  >();
  let streamProducerKeys: string[] = [];
  let deferredProducerKeys: string[] = [];

  const entry = asEntry(space.compose('return-only-producer-runtime', {
    entry: { payload: required<{ readonly big: string }>() },
    exit: {
      stream: required<ManagedStream<string, never>>(),
      def: required<Deferred<string>>(),
    },
    stages: [],
    ending: space.defineStage({
      name: 'return-only',
      request: { needs: { payload: required<{ readonly big: string }>() } },
      return: {
        provides: {
          stream: required<ManagedStream<string, never>>(),
          def: required<Deferred<string>>(),
        },
      },
      execute: async ({ payload }, scope) => {
        const tag = payload.big;
        return {
          stream: scope.createStream<string>(async function* (producer) {
            streamProducerKeys = Object.keys(producer);
            expect('next' in producer).toBe(false);
            expect('into' in producer).toBe(false);
            yield { ok: true, value: tag };
          }),
          def: scope.createDeferred<string>(async producer => {
            deferredProducerKeys = Object.keys(producer);
            expect('next' in producer).toBe(false);
            expect('into' in producer).toBe(false);
            return tag;
          }),
        };
      },
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, { payload: { big: 'hello' } }, { services });
  const answer = await call;
  const cursor = host.read(answer.stream);
  expect((await cursor.next()).value).toEqual({ ok: true, value: 'hello' });
  expect((await cursor.next()).done).toBe(true);
  expect(await host.read(answer.def)).toBe('hello');
  expect(streamProducerKeys).not.toContain('next');
  expect(streamProducerKeys).not.toContain('into');
  expect(deferredProducerKeys).not.toContain('next');
  expect(deferredProducerKeys).not.toContain('into');
  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('drains remaining live handles on error teardown when waitUntil throws during drainAutoDrainable in Executor.answer', async () => {
  const space = defineFacts<
    object,
    {
      errA: ManagedStream<number, string>;
      errB: ManagedStream<number, string>;
      out: ManagedStream<number, never>;
    }
  >();

  let errADrained = false;
  let errBDrained = false;
  let outDrained = false;
  const waitUntilBoom = new Error('waitUntil rejected first task');

  const inner = space.defineStage({
    name: 'inner',
    return: {
      provides: {
        errA: required<ManagedStream<number, string>>(),
        errB: required<ManagedStream<number, string>>(),
        out: required<ManagedStream<number, never>>(),
      },
    },
    execute: async (_facts, scope) => ({
      errA: scope.createStream<number, string>(async function* () {
        yield { ok: false, error: 'a' };
        errADrained = true;
      }),
      errB: scope.createStream<number, string>(async function* () {
        yield { ok: false, error: 'b' };
        errBDrained = true;
      }),
      out: scope.createStream<number>(async function* () {
        yield { ok: true, value: 1 };
        outDrained = true;
      }),
    }),
  });

  const outer = space.defineStage({
    name: 'outer',
    through: {
      response: {
        needs: {
          errA: required<ManagedStream<number, string>>(),
          errB: required<ManagedStream<number, string>>(),
          out: required<ManagedStream<number, never>>(),
        },
        consumes: ['errA', 'errB'],
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      // Read both errA and errB to their terminal Err items so both become autoDrainOnExit.
      expect((await scope.read(back.errA).next()).value).toEqual({ ok: false, error: 'a' });
      expect((await scope.read(back.errB).next()).value).toEqual({ ok: false, error: 'b' });
      const { errA: _, errB: __, ...rest } = back;
      return rest;
    },
  });

  const entry = asEntry(space.compose('answer-drain-order', {
    entry: {},
    exit: { out: required<ManagedStream<number, never>>() },
    stages: [outer],
    ending: inner,
  }));

  const background: Promise<unknown>[] = [];
  let waitUntilCalls = 0;
  const host = createHostScope({
    signal: new AbortController().signal,
    waitUntil: work => {
      waitUntilCalls += 1;
      if (waitUntilCalls === 1) {
        // Attach a catch before throwing so the already-started drain doesn't trigger unhandledRejection.
        background.push(work.catch(() => undefined));
        throw waitUntilBoom;
      }
      background.push(work);
    },
  });

  const call = host.run(entry, {}, { services: {} });
  await expect(call).rejects.toBe(waitUntilBoom);
  host.abort(call).discard();
  host.close();
  await Promise.all(background);
  expect(errADrained).toBe(true);
  expect(errBDrained).toBe(true);
  expect(outDrained).toBe(true);
});

it('drains every live handle and preserves the original stage panic even when waitUntil throws on every call during error teardown', async () => {
  const space = defineFacts<{ kind: 'parent' | 'child-a' | 'child-b' }, { ok: boolean }>();
  const stageBoom = new Error('original stage panic');
  const childABoom = new Error('orphaned child A panic');
  const childBBoom = new Error('orphaned child B panic');
  const waitUntilBoom = new Error('waitUntil scheduler broken');
  let streamADrained = false;
  let streamBDrained = false;
  let waitUntilAttempts = 0;

  const entry = asEntry(space.compose('persistent-throwing-wait-until', {
    entry: { kind: required<'parent' | 'child-a' | 'child-b'>() },
    exit: { ok: required<boolean>() },
    stages: [
      space.defineStage({
        name: 'parent',
        through: {
          request: {
            needs: { kind: required<'parent' | 'child-a' | 'child-b'>() },
            provides: { kind: required<'parent' | 'child-a' | 'child-b'>() },
          },
        },
        execute: async (facts, scope) => {
          scope.createStream<number>(async function* () {
            yield { ok: true, value: 1 };
            streamADrained = true;
          });
          scope.createStream<number>(async function* () {
            yield { ok: true, value: 2 };
            streamBDrained = true;
          });
          void scope.next({ ...facts, kind: 'child-a' });
          void scope.next({ ...facts, kind: 'child-b' });
          await flushMacrotask();
          throw stageBoom;
        },
      }),
    ],
    ending: space.defineStage({
      name: 'child',
      request: { needs: { kind: required<'parent' | 'child-a' | 'child-b'>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ kind }) => {
        if (kind === 'child-a') throw childABoom;
        throw childBBoom;
      },
    }),
  }));

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on('unhandledRejection', onUnhandled);
  try {
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {
        waitUntilAttempts += 1;
        throw waitUntilBoom;
      },
    });
    const call = host.run(entry, { kind: 'parent' }, { services: {} });
    await expect(call).rejects.toBe(stageBoom);
    host.abort(call).discard();
    host.close();
    await flushMacrotask();
    await flushMacrotask();
    expect(waitUntilAttempts).toBe(4);
    expect(streamADrained).toBe(true);
    expect(streamBDrained).toBe(true);
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
