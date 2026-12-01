import { expect, it } from 'vitest';

import { flushMacrotask, hostFor } from './run-fixture.ts';
import {
  asEntry,
  createHostScope,
  defineFacts,
  optional,
  required,
  transform,
} from '../src/index.ts';
import type { Deferred, ManagedStream } from '../src/index.ts';

it('supports transform with invocation-local closure and omitted request or response sides', async () => {
  type Rq = { input: string };
  type Rs = { output: string };
  const space = defineFacts<Rq, Rs>();

  const captureAndTag = space.defineStage({
    name: 'capture-tag',
    through: {
      request: { needs: { input: required<string>() }, provides: { input: required<string>() } },
      response: { needs: { output: required<string>() }, provides: { output: required<string>() } },
    },
    execute: transform(() => {
      let seen = '';
      return {
        request: facts => {
          seen = facts.input;
          return { ...facts, input: facts.input.toUpperCase() };
        },
        response: back => ({ ...back, output: `${seen}->${back.output}` }),
      };
    }),
  });

  const requestOnlyTransform = space.defineStage({
    name: 'req-only',
    through: {
      request: { needs: { input: required<string>() }, provides: { input: required<string>() } },
    },
    execute: transform(() => ({
      request: facts => ({ ...facts, input: `[${facts.input}]` }),
    })),
  });

  const end = space.defineStage({
    name: 'end',
    request: { needs: { input: required<string>() } },
    return: { provides: { output: required<string>() } },
    execute: async ({ input }) => ({ output: input }),
  });

  const entry = asEntry(space.compose('transform-chain', {
    entry: { input: required<string>() },
    exit: { output: required<string>() },
    stages: [captureAndTag, requestOnlyTransform],
    ending: end,
  }));

  const { host, services } = hostFor({});
  const call = host.run(entry, { input: 'Floway' }, { services });
  expect(await call).toEqual({ output: 'Floway->[FLOWAY]' });
  host.abort(call).discard();
  host.close();
});

it('validates checkEntry before transferring caller handle custody on both host.run and scope.run', async () => {
  type SubRq = { stream: ManagedStream<string, never>; label: string };
  type SubRs = { ok: boolean };
  const subSpace = defineFacts<SubRq, SubRs>();
  const subEntry = asEntry(subSpace.compose('sub-with-stream', {
    entry: { stream: required<ManagedStream<string, never>>(), label: required<string>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: subSpace.defineStage({
      name: 'sub-end',
      request: { needs: { stream: required<ManagedStream<string, never>>(), label: required<string>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ stream }, scope) => {
        scope.discard(stream);
        return { ok: true };
      },
    }),
  }));

  // 1. Inside scope.run: invalid entry (missing required key or undeclared extra key)
  //    must throw BEFORE stealing caller's stream custody, so the caller can still read it!
  const parentSpace = defineFacts<object, { text: string }>();
  const parentEntry = asEntry(parentSpace.compose('parent-keeps-custody', {
    entry: {},
    exit: { text: required<string>() },
    stages: [],
    ending: parentSpace.defineStage({
      name: 'parent-end',
      return: { provides: { text: required<string>() } },
      execute: async (_facts, scope) => {
        const stream = scope.createStream<string>(async function* () {
          yield { ok: true, value: 'still-mine' };
        });

        expect(() => scope.run(subEntry, { stream } as never, { services: {} }))
          .toThrow('Pipeline "sub-with-stream" entry is missing "label"');
        expect(() => scope.run(subEntry, { stream, label: 'ok', extra: 1 } as never, { services: {} }))
          .toThrow('Pipeline "sub-with-stream" entry received undeclared "extra"');

        // Caller STILL holds custody of `stream` and can read it to completion.
        const cursor = scope.read(stream);
        const first = await cursor.next();
        expect(first).toEqual({ done: false, value: { ok: true, value: 'still-mine' } });
        expect((await cursor.next()).done).toBe(true);
        return { text: 'kept' };
      },
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(parentEntry, {}, { services });
  expect(await call).toEqual({ text: 'kept' });
  host.abort(call).discard();

  // 2. At root host.run: failed checkEntry must NOT steal a handle held by the root host.
  const producerEntry = asEntry(defineFacts<object, { stream: ManagedStream<string, never> }>().compose('host-stream', {
    entry: {},
    exit: { stream: required<ManagedStream<string, never>>() },
    stages: [],
    ending: defineFacts<object, { stream: ManagedStream<string, never> }>().defineStage({
      name: 'emit',
      return: { provides: { stream: required<ManagedStream<string, never>>() } },
      execute: async (_facts, scope) => ({
        stream: scope.createStream<string>(async function* () {
          yield { ok: true, value: 'host-owned' };
        }),
      }),
    }),
  }));

  const producerCall = host.run(producerEntry, {}, { services });
  const { stream } = await producerCall;
  expect(() => host.run(subEntry, { stream, label: 'ok', bogus: true } as never, { services }))
    .toThrow('Pipeline "sub-with-stream" entry received undeclared "bogus"');
  const cursor = host.read(stream);
  expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: 'host-owned' } });
  expect((await cursor.next()).done).toBe(true);
  host.abort(producerCall).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('handles concurrent cursor.next() hitting native done without racing into a custody error', async () => {
  const space = defineFacts<object, { stream: ManagedStream<number, never> }>();
  const gate = Promise.withResolvers<void>();
  const entry = asEntry(space.compose('concurrent-done', {
    entry: {},
    exit: { stream: required<ManagedStream<number, never>>() },
    stages: [],
    ending: space.defineStage({
      name: 'emit',
      return: { provides: { stream: required<ManagedStream<number, never>>() } },
      execute: async (_facts, scope) => ({
        stream: scope.createStream<number>(async function* () {
          yield { ok: true, value: 1 };
          await gate.promise;
        }),
      }),
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  const { stream } = await call;
  const cursor = host.read(stream);

  expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: 1 } });

  // Issue two concurrent next() calls before native done resolves.
  const firstDone = cursor.next();
  const secondDone = cursor.next();
  gate.resolve();
  expect(await firstDone).toEqual({ done: true, value: undefined });
  expect(await secondDone).toEqual({ done: true, value: undefined });
  // Additional next() after done continues returning done cleanly.
  expect(await cursor.next()).toEqual({ done: true, value: undefined });
  // cursor.discard() after normal completion is safely idempotent.
  expect(() => cursor.discard()).not.toThrow();

  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('surfaces unawaited Deferred.read() rejections and handles custom and throwing thenables safely', async () => {
  const space = defineFacts<{ mode: 'unawaited-reject' | 'custom-thenable' | 'throwing-then' | 'throwing-getter' | 'non-promise' }, { def: Deferred<string> }>();
  const boom = new Error('deferred read panic');
  const thenBoom = new Error('sync throw inside then');
  const getterBoom = new Error('sync throw in then getter');

  const entry = asEntry(space.compose('deferred-edges', {
    entry: { mode: required<'unawaited-reject' | 'custom-thenable' | 'throwing-then' | 'throwing-getter' | 'non-promise'>() },
    exit: { def: required<Deferred<string>>() },
    stages: [],
    ending: space.defineStage({
      name: 'def-stage',
      request: { needs: { mode: required<'unawaited-reject' | 'custom-thenable' | 'throwing-then' | 'throwing-getter' | 'non-promise'>() } },
      return: { provides: { def: required<Deferred<string>>() } },
      execute: async ({ mode }, scope) => ({
        def: scope.createDeferred<string>(producer => {
          if (mode === 'unawaited-reject') return Promise.reject(boom);
          if (mode === 'custom-thenable') {
            return {
              then(resolve: (value: string) => void) {
                resolve(`custom:${producer.signal.aborted}`);
              },
            } as unknown as Promise<string>;
          }
          if (mode === 'throwing-then') {
            return {
              then() {
                throw thenBoom;
              },
            } as unknown as Promise<string>;
          }
          if (mode === 'throwing-getter') {
            return {
              get then() {
                throw getterBoom;
              },
            } as unknown as Promise<string>;
          }
          return 123 as unknown as Promise<string>;
        }),
      }),
    }),
  }));

  // 1. Unawaited Deferred.read() rejection MUST surface as a real unhandledRejection (never swallowed).
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { mode: 'unawaited-reject' }, { services });
    const { def } = await call;
    await flushMacrotask(); // Deferred already settled rejected while unopened; no unhandledRejection yet!

    const unhandled = Promise.withResolvers<unknown>();
    const onUnhandled = (reason: unknown): void => {
      unhandled.resolve(reason);
    };
    process.once('unhandledRejection', onUnhandled);
    try {
      void host.read(def);
      expect(await unhandled.promise).toBe(boom);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 2. Custom non-Promise thenable resolves cleanly and supports multiple .then handlers.
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { mode: 'custom-thenable' }, { services });
    const { def } = await call;
    const p = host.read(def);
    const [a, b] = await Promise.all([p.then(v => `a:${v}`), p.then(v => `b:${v}`)]);
    expect(a).toBe('a:custom:false');
    expect(b).toBe('b:custom:false');
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 3. Throwing thenable turns synchronous throw inside .then into a normal deferred rejection.
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { mode: 'throwing-then' }, { services });
    const { def } = await call;
    await expect(host.read(def)).rejects.toBe(thenBoom);
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 4. Throwing .then getter and non-Promise return fail loudly at creation and clean up producer.
  {
    const { host, services, errors, settle } = hostFor({});
    const call1 = host.run(entry, { mode: 'throwing-getter' }, { services });
    await expect(call1).rejects.toBe(getterBoom);
    host.abort(call1).discard();

    const call2 = host.run(entry, { mode: 'non-promise' }, { services });
    await expect(call2).rejects.toThrow('A pipeline deferred factory must return a Promise');
    host.abort(call2).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }
});

it('rejects calling execute scope methods after exit, invalid abort/discard keys, and invalid createHostScope options', async () => {
  expect(() => createHostScope(null as never)).toThrow('createHostScope requires { signal, waitUntil }');
  expect(() => createHostScope({ signal: {} as AbortSignal, waitUntil: () => {} })).toThrow('AbortSignal');
  expect(() => createHostScope({ signal: new AbortController().signal, waitUntil: null as never })).toThrow('waitUntil');

  let leakedNext: ((facts: object) => Promise<object>) | undefined;
  let leakedDetach: ((worker: () => Promise<void>) => void) | undefined;
  const space = defineFacts<object, { ok: boolean }>();
  const entry = asEntry(space.compose('post-exit-scope', {
    entry: {},
    exit: { ok: required<boolean>() },
    stages: [
      space.defineStage({
        name: 'outer',
        through: {},
        execute: async (facts, scope) => {
          leakedNext = scope.next;
          leakedDetach = scope.detach;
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
  expect(() => host.abort(Promise.resolve())).toThrow('original promise of a child call');
  expect(() => host.discard(Promise.resolve())).toThrow('pipeline handle or the original promise');
  expect(() => host.discard({} as never)).toThrow('pipeline handle or the original promise');

  const call = host.run(entry, {}, { services });
  expect(await call).toEqual({ ok: true });
  expect(() => leakedNext!({})).toThrow('Stage "outer" scope has exited');
  expect(() => leakedDetach!(async () => {})).toThrow('Stage "outer" scope has exited');

  host.abort(call).discard();
  host.close();
  // Calling close() again after clean close is idempotent.
  expect(() => host.close()).not.toThrow();
  expect(() => host.run(entry, {}, { services })).toThrow('HostScope has exited');
});

it('rejects non-Result stream frames, non-AsyncGenerator stream factories, and invalid wrapper handles', async () => {
  const space = defineFacts<{ mode: 'bad-gen' | 'bad-frame' | 'bad-wrap-stream' | 'bad-wrap-def' }, { stream: ManagedStream<number, never>; def: Deferred<number> }>();
  const entry = asEntry(space.compose('stream-guards', {
    entry: { mode: required<'bad-gen' | 'bad-frame' | 'bad-wrap-stream' | 'bad-wrap-def'>() },
    exit: { stream: optional<ManagedStream<number, never>>(), def: optional<Deferred<number>>() },
    stages: [],
    ending: space.defineStage({
      name: 'guard-end',
      request: { needs: { mode: required<'bad-gen' | 'bad-frame' | 'bad-wrap-stream' | 'bad-wrap-def'>() } },
      return: { provides: { stream: optional<ManagedStream<number, never>>(), def: optional<Deferred<number>>() } },
      execute: async ({ mode }, scope) => {
        if (mode === 'bad-gen') {
          return { stream: scope.createStream((() => ({})) as never) };
        }
        if (mode === 'bad-frame') {
          return {
            stream: scope.createStream<number>(async function* () {
              yield 'not-a-result' as never;
            }),
          };
        }
        if (mode === 'bad-wrap-stream') {
          const def = scope.createDeferred(async () => 1);
          return { stream: scope.wrapStream(def as never, async function* () {}) };
        }
        const stream = scope.createStream<number>(async function* () {});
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
