import { expect, it, vi } from 'vitest';

import { flushMacrotask, hostFor } from './run-fixture.ts';
import { asEntry, defineFacts, defineStage, optional, required } from '../src/index.ts';
import type { Deferred, ManagedStream, Pipeline, Result } from '../src/index.ts';

it('failover aborts and discards a losing candidate including undeclared composite handles (http.body, outcome.stream, httpResult.value.body)', async () => {
  interface HttpResp {
    readonly status: number;
    readonly body: Uint8Array | ManagedStream<Uint8Array, string> | null;
  }
  type Outcome =
    | { readonly kind: 'stream'; readonly stream: ManagedStream<string, string> }
    | { readonly kind: 'error'; readonly message: string }
    | { readonly kind: 'result'; readonly value: string };
  type HttpResult = Result<HttpResp, { readonly reason: string }>;

  type Rq = { candidate: number };
  type Rs = {
    outcome: Outcome;
    http: HttpResp | null;
    httpResult: HttpResult;
    usage: Deferred<number>;
  };

  const space = defineFacts<Rq, Rs>({
    handles: {
      response: {
        http: [['body']],
        outcome: [['stream']],
        httpResult: [['value', 'body']],
      },
    },
  });

  const attempts: number[] = [];
  const abortedDrains: string[] = [];
  const deferredUsage = Promise.withResolvers<number>();

  // Failover declares ONLY `outcome` (not `http`, `httpResult`, or `usage`).
  const failover = space.defineStage({
    name: 'failover',
    through: {
      request: { needs: { candidate: required<number>() }, provides: { candidate: required<number>() } },
      response: { needs: { outcome: required<Outcome>() } },
    },
    execute: async (facts, scope) => {
      let current = facts.candidate;
      while (true) {
        const attemptCall = scope.next({ ...facts, candidate: current });
        const attemptAnswer = await attemptCall;
        if (attemptAnswer.outcome.kind === 'result') return attemptAnswer;
        scope.abort(attemptCall, 'losing-candidate').discard();
        current += 1;
      }
    },
  });

  const attempt = space.defineStage({
    name: 'attempt',
    request: { needs: { candidate: required<number>() } },
    return: {
      provides: {
        outcome: required<Outcome>(),
        http: required<HttpResp | null>(),
        httpResult: required<HttpResult>(),
        usage: optional<Deferred<number>>(),
      },
    },
    execute: async ({ candidate }, scope) => {
      attempts.push(candidate);
      if (candidate === 1) {
        return {
          outcome: { kind: 'error', message: 'retryable-400' },
          http: {
            status: 400,
            body: scope.createStream<Uint8Array, string>(async function* (producer) {
              yield { ok: true, value: new Uint8Array([1]) };
              if (producer.signal.aborted) abortedDrains.push('http.body');
            }),
          },
          httpResult: {
            ok: true,
            value: {
              status: 400,
              body: scope.createStream<Uint8Array, string>(async function* (producer) {
                yield { ok: true, value: new Uint8Array([2]) };
                if (producer.signal.aborted) abortedDrains.push('httpResult.value.body');
              }),
            },
          },
          usage: scope.createDeferred(async () => await deferredUsage.promise),
        };
      }
      if (candidate === 2) {
        return {
          outcome: {
            kind: 'stream',
            stream: scope.createStream<string, string>(async function* (producer) {
              yield { ok: true, value: 'abandoned-stream-chunk' };
              if (producer.signal.aborted) abortedDrains.push('outcome.stream');
            }),
          },
          http: null,
          httpResult: { ok: false, error: { reason: 'unused' } },
        };
      }
      return {
        outcome: { kind: 'result', value: 'winner' },
        http: null,
        httpResult: { ok: false, error: { reason: 'unused' } },
      };
    },
  });

  const entry = asEntry(space.compose('failover-composite', {
    entry: { candidate: required<number>() },
    exit: {
      outcome: required<Outcome>(),
      http: required<HttpResp | null>(),
      httpResult: required<HttpResult>(),
      usage: optional<Deferred<number>>(),
    },
    stages: [failover],
    ending: attempt,
  }));

  const { host, services, background, errors, settle } = hostFor({});
  const call = host.run(entry, { candidate: 1 }, { services });
  const answer = await call;
  expect(answer.outcome).toEqual({ kind: 'result', value: 'winner' });
  expect(attempts).toEqual([1, 2, 3]);
  expect(background).toHaveLength(4);
  deferredUsage.resolve(42);
  host.abort(call).discard();
  host.close();
  await settle();
  expect(abortedDrains.sort()).toEqual(['http.body', 'httpResult.value.body', 'outcome.stream']);
  expect(errors).toEqual([]);
});

it.each(['discard-ok', 'auto-drain-err', 'panic'] as const)('collector incrementally reads stream (%s)', async mode => {
  type Rs = { body: ManagedStream<string, string>; scalar: string };
  const space = defineFacts<object, Rs>();
  const failure = new Error('source read panic');
  const drainGate = Promise.withResolvers<void>();
  let tailDrained = false;

  const source = space.defineStage({
    name: 'source',
    return: { provides: { body: required<ManagedStream<string, string>>() } },
    execute: async (_facts, scope) => ({
      body: scope.createStream<string, string>(async function* () {
        yield { ok: true, value: 'first' };
        if (mode === 'panic') throw failure;
        if (mode === 'auto-drain-err') {
          yield { ok: false, error: 'upstream-err' };
          await drainGate.promise;
          tailDrained = true;
          return;
        }
        yield { ok: true, value: 'second' };
        await drainGate.promise;
        tailDrained = true;
      }),
    }),
  });

  const collector = space.defineStage({
    name: 'collector',
    through: {
      response: {
        needs: { body: required<ManagedStream<string, string>>() },
        consumes: ['body'],
        provides: { scalar: required<string>() },
      },
    },
    execute: async (facts, scope) => {
      const { body, ...rest } = await scope.next(facts);
      const cursor = scope.read(body);
      const chunks: string[] = [];
      for await (const frame of cursor) {
        if (!frame.ok) {
          // Terminal Err satisfies read obligation; runtime drains tail on exit without manual discard.
          return { ...rest, scalar: `err:${frame.error}` };
        }
        chunks.push(frame.value);
        if (mode === 'discard-ok') {
          cursor.discard();
          return { ...rest, scalar: chunks.join(',') };
        }
      }
      return { ...rest, scalar: chunks.join(',') };
    },
  });

  const entry = asEntry(space.compose('collect', {
    entry: {},
    exit: { scalar: required<string>() },
    stages: [collector],
    ending: source,
  }));

  const { host, services, background, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  if (mode === 'panic') {
    await expect(call).rejects.toBe(failure);
    host.abort(call).discard();
    host.close();
    expect(background).toHaveLength(0);
    return;
  }

  const answer = await call;
  expect(answer.scalar).toBe(mode === 'discard-ok' ? 'first' : 'err:upstream-err');
  expect(tailDrained).toBe(false);
  expect(background).toHaveLength(1);
  drainGate.resolve();
  host.abort(call).discard();
  host.close();
  await settle();
  expect(tailDrained).toBe(true);
  expect(errors).toEqual([]);
});

it('hosted tools runs ReAct rounds through producer.next, propagates panics, and enforces producer exit discard on stream and deferred producers', async () => {
  type Rq = { round: number; mode: 'ok' | 'panic' | 'leak-stream' | 'leak-deferred' };
  type Rs = {
    events: ManagedStream<number, never>;
    summary: Deferred<number>;
    roundValue: number;
  };
  const space = defineFacts<Rq, Rs>();
  const round2Panic = new Error('round 2 exploded');

  const hostedTools = space.defineStage({
    name: 'hosted-tools',
    through: {
      request: { needs: { round: required<number>(), mode: required<Rq['mode']>() }, provides: { round: required<number>() } },
      response: {
        needs: { roundValue: required<number>() },
        provides: {
          events: optional<ManagedStream<number, never>>(),
          summary: optional<Deferred<number>>(),
        },
      },
    },
    execute: async (facts, scope) => {
      const first = await scope.next(facts);
      if (facts.mode === 'leak-deferred') {
        const summary = scope.createDeferred<number>(async producer => {
          const second = await producer.next({ ...facts, round: facts.round + 1 });
          // Intentionally omit producer.discard(second) even though N === 1 and 0 live handles!
          return second.roundValue;
        });
        return { ...first, summary };
      }
      const events = scope.createStream<number>(async function* (producer) {
        yield { ok: true, value: first.roundValue };
        const secondCall = producer.next({ ...facts, round: facts.round + 1 });
        const second = await secondCall;
        yield { ok: true, value: second.roundValue };
        if (facts.mode !== 'leak-stream') producer.discard(secondCall);
      });
      return { ...first, events };
    },
  });

  const roundEnd = space.defineStage({
    name: 'round-end',
    request: { needs: { round: required<number>(), mode: required<Rq['mode']>() } },
    return: { provides: { roundValue: required<number>() } },
    execute: async ({ round, mode }) => {
      if (round === 2 && mode === 'panic') throw round2Panic;
      return { roundValue: round * 10 };
    },
  });

  const entry = asEntry(space.compose('hosted-tools-react', {
    entry: { round: required<number>(), mode: required<Rq['mode']>() },
    exit: {
      roundValue: required<number>(),
      events: optional<ManagedStream<number, never>>(),
      summary: optional<Deferred<number>>(),
    },
    stages: [hostedTools],
    ending: roundEnd,
  }));

  // 1. Happy path across ReAct rounds.
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { round: 1, mode: 'ok' }, { services });
    const answer = await call;
    const items: number[] = [];
    for await (const frame of host.read(answer.events!)) {
      if (frame.ok) items.push(frame.value);
    }
    expect(items).toEqual([10, 20]);
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 2. Second-round child panic becomes a stream panic on the hosted-tools stream.
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { round: 1, mode: 'panic' }, { services });
    const answer = await call;
    const cursor = host.read(answer.events!);
    expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: 10 } });
    await expect(cursor.next()).rejects.toBe(round2Panic);
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 3. Stream producer exiting normally with undiscarded fulfilled producer.next() triggers leak panic.
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { round: 1, mode: 'leak-stream' }, { services });
    const answer = await call;
    const cursor = host.read(answer.events!);
    expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: 10 } });
    expect(await cursor.next()).toEqual({ done: false, value: { ok: true, value: 20 } });
    await expect(cursor.next()).rejects.toThrow('producer exited with 1 undiscarded child call(s)');
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 4. Deferred producer exiting normally with undiscarded fulfilled producer.next() triggers leak panic.
  {
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { round: 1, mode: 'leak-deferred' }, { services });
    const answer = await call;
    await expect(host.read(answer.summary!)).rejects.toThrow('producer exited with 1 undiscarded child call(s)');
    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }
});

it('401 retry discards prior call before retrying and can return declared in-place answer after 0-handle fulfilled call', async () => {
  type Rq = { token: string; retryable: boolean };
  type Rs = { status: number; body: string };
  const space = defineFacts<Rq, Rs>();
  const seenTokens: string[] = [];

  const authRetry = space.defineStage({
    name: 'auth-retry',
    through: {
      request: { needs: { token: required<string>(), retryable: required<boolean>() }, provides: { token: required<string>() } },
      response: { needs: { status: required<number>(), body: required<string>() } },
    },
    return: { provides: { status: required<number>(), body: required<string>() } },
    execute: async (facts, scope) => {
      const first = scope.next(facts);
      const firstRes = await first;
      if (firstRes.status !== 401) return firstRes;
      if (!facts.retryable) {
        // Sole fulfilled continuation holds zero live handles -> declared in-place return is permitted directly.
        return { status: 401, body: 'in-place-auth-failed' };
      }
      scope.discard(first);
      return await scope.next({ ...facts, token: 'refreshed' });
    },
  });

  const httpCall = space.defineStage({
    name: 'http-call',
    request: { needs: { token: required<string>() } },
    return: { provides: { status: required<number>(), body: required<string>() } },
    execute: async ({ token }) => {
      seenTokens.push(token);
      if (token === 'stale') return { status: 401, body: 'expired' };
      return { status: 200, body: `ok:${token}` };
    },
  });

  const entry = asEntry(space.compose('retry-401', {
    entry: { token: required<string>(), retryable: required<boolean>() },
    exit: { status: required<number>(), body: required<string>() },
    stages: [authRetry],
    ending: httpCall,
  }));

  const { host, services, errors, settle } = hostFor({});
  const retryCall = host.run(entry, { token: 'stale', retryable: true }, { services });
  expect(await retryCall).toEqual({ status: 200, body: 'ok:refreshed' });
  expect(seenTokens).toEqual(['stale', 'refreshed']);
  host.abort(retryCall).discard();

  const noRetryCall = host.run(entry, { token: 'stale', retryable: false }, { services });
  expect(await noRetryCall).toEqual({ status: 401, body: 'in-place-auth-failed' });
  host.abort(noRetryCall).discard();

  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('guard yields Err before discarding source, encoder auto-drains on exit, and host abort interrupts upstream drain', async () => {
  type Rs = {
    raw: ManagedStream<string, string>;
    guarded: ManagedStream<string, string>;
    encoded: ManagedStream<Uint8Array, never>;
  };
  const space = defineFacts<object, Rs>();
  const events: string[] = [];
  const upstreamDone = Promise.withResolvers<void>();

  const upstream = space.defineStage({
    name: 'upstream',
    return: { provides: { raw: required<ManagedStream<string, string>>() } },
    execute: async (_facts, scope) => ({
      raw: scope.createStream<string, string>(async function* (producer) {
        yield { ok: true, value: 'bad-ok-frame' };
        events.push('upstream-resumed-for-drain');
        await new Promise<void>(resolve => {
          if (producer.signal.aborted) {
            resolve();
            return;
          }
          producer.signal.addEventListener('abort', () => {
            events.push('upstream-aborted');
            resolve();
          }, { once: true });
        });
        upstreamDone.resolve();
      }),
    }),
  });

  const guard = space.defineStage({
    name: 'guard',
    through: {
      response: {
        needs: { raw: required<ManagedStream<string, string>>() },
        consumes: ['raw'],
        provides: { guarded: required<ManagedStream<string, string>>() },
      },
    },
    execute: async (facts, scope) => {
      const { raw, ...rest } = await scope.next(facts);
      return {
        ...rest,
        guarded: scope.wrapStream(raw, async function* (inner, producer) {
          const cursor = producer.read(inner);
          for await (const frame of cursor) {
            if (frame.ok && frame.value === 'bad-ok-frame') {
              events.push('guard-before-yield-err');
              yield { ok: false, error: 'policy-violation' };
              events.push('guard-after-yield-resumed');
              cursor.discard();
              return;
            }
            yield frame;
          }
        }),
      };
    },
  });

  const encoder = space.defineStage({
    name: 'encoder',
    through: {
      response: {
        needs: { guarded: required<ManagedStream<string, string>>() },
        consumes: ['guarded'],
        provides: { encoded: required<ManagedStream<Uint8Array, never>>() },
      },
    },
    execute: async (facts, scope) => {
      const { guarded, ...rest } = await scope.next(facts);
      return {
        ...rest,
        encoded: scope.wrapStream(guarded, async function* (inner, producer) {
          const cursor = producer.read(inner);
          for await (const frame of cursor) {
            if (!frame.ok) {
              events.push('encoder-yields-error-bytes');
              yield { ok: true, value: new TextEncoder().encode(frame.error) };
              // Return normally without manual discard; runtime drains guard tail on exit!
              return;
            }
            yield { ok: true, value: new TextEncoder().encode(frame.value) };
          }
        }),
      };
    },
  });

  const entry = asEntry(space.compose('guard-encode', {
    entry: {},
    exit: { encoded: required<ManagedStream<Uint8Array, never>>() },
    stages: [encoder, guard],
    ending: upstream,
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  const { encoded } = await call;
  const chunks: string[] = [];
  for await (const frame of host.read(encoded)) {
    if (frame.ok) chunks.push(new TextDecoder().decode(frame.value));
  }
  expect(chunks).toEqual(['policy-violation']);
  // Guard yielded Err BEFORE upstream resumed for drain, and encoder yielded error bytes before guard resumed!
  expect(events.slice(0, 3)).toEqual([
    'guard-before-yield-err',
    'encoder-yields-error-bytes',
    'guard-after-yield-resumed',
  ]);
  host.abort(call, 'client-finished').discard();
  host.close();
  await upstreamDone.promise;
  await settle();
  expect(events).toContain('upstream-resumed-for-drain');
  expect(events).toContain('upstream-aborted');
  expect(errors).toEqual([]);
});

it('discarded source stream panic reaches host waitUntil while business delivery succeeds', async () => {
  const drainError = new Error('background drain explosion');
  type Rs = { body: ManagedStream<string, never>; result: string };
  const space = defineFacts<object, Rs>();

  const entry = asEntry(space.compose('drain-panic', {
    entry: {},
    exit: { result: required<string>() },
    stages: [
      space.defineStage({
        name: 'consumer',
        through: {
          response: {
            needs: { body: required<ManagedStream<string, never>>() },
            consumes: ['body'],
            provides: { result: required<string>() },
          },
        },
        execute: async (facts, scope) => {
          const { body, ...rest } = await scope.next(facts);
          const cursor = scope.read(body);
          const first = await cursor.next();
          cursor.discard();
          return { ...rest, result: first.done ? '' : (first.value.ok ? first.value.value : '') };
        },
      }),
    ],
    ending: space.defineStage({
      name: 'source',
      return: { provides: { body: required<ManagedStream<string, never>>() } },
      execute: async (_facts, scope) => ({
        body: scope.createStream<string>(async function* () {
          yield { ok: true, value: 'delivered' };
          throw drainError;
        }),
      }),
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  expect(await call).toEqual({ result: 'delivered' });
  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([drainError]);
  expect(errors[0]).toBe(drainError);
});

it('detach registers synchronously with waitUntil, runs worker in next microtask with WorkerScope, and routes sync/async failures', async () => {
  interface Svc { readonly store: string[] }
  const space = defineFacts<{ mode: 'ok' | 'sync-throw' | 'async-reject' }, { ok: boolean }, Svc>();
  const syncBoom = new Error('sync detach throw');
  const asyncBoom = new Error('async detach reject');
  const timeline: string[] = [];
  let activeBackground: readonly Promise<unknown>[] = [];
  let backgroundBeforeDetach = -1;
  let backgroundAfterDetachSync = -1;

  const entry = asEntry(space.compose('detach-side-effect', {
    entry: { mode: required<'ok' | 'sync-throw' | 'async-reject'>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'persist',
      request: { needs: { mode: required<'ok' | 'sync-throw' | 'async-reject'>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ mode }, scope) => {
        timeline.push('before-detach');
        backgroundBeforeDetach = activeBackground.length;
        scope.detach(workerScope => {
          timeline.push('worker-invoked');
          expect(Object.keys(workerScope).sort()).toEqual(['log', 'services']);
          if (mode === 'sync-throw') throw syncBoom;
          if (mode === 'async-reject') return Promise.reject(asyncBoom);
          workerScope.services.store.push('persisted');
          return Promise.resolve();
        });
        backgroundAfterDetachSync = activeBackground.length;
        timeline.push('after-detach-sync');
        return { ok: true };
      },
    }),
  }));

  for (const mode of ['ok', 'sync-throw', 'async-reject'] as const) {
    timeline.length = 0;
    backgroundBeforeDetach = -1;
    backgroundAfterDetachSync = -1;
    const store: string[] = [];
    const { host, services, background, errors, settle } = hostFor<Svc>({ store });
    activeBackground = background;
    const call = host.run(entry, { mode }, { services });
    expect(await call).toEqual({ ok: true });
    // Registered synchronously inside execute right after scope.detach, before execute returned.
    expect(backgroundBeforeDetach).toBe(0);
    expect(backgroundAfterDetachSync).toBe(1);
    expect(background).toHaveLength(1);
    expect(timeline.slice(0, 2)).toEqual(['before-detach', 'after-detach-sync']);
    host.abort(call).discard();
    host.close();
    await settle();
    expect(timeline).toEqual(['before-detach', 'after-detach-sync', 'worker-invoked']);
    if (mode === 'ok') {
      expect(store).toEqual(['persisted']);
      expect(errors).toEqual([]);
    } else if (mode === 'sync-throw') {
      expect(errors).toEqual([syncBoom]);
    } else {
      expect(errors).toEqual([asyncBoom]);
    }
  }
});

it('receiving stage wraps inner stream and inner deferred into fresh handles', async () => {
  type Rs = { stream: ManagedStream<string, never>; def: Deferred<number> };
  const space = defineFacts<object, Rs>();

  const entry = asEntry(space.compose('wrap-both', {
    entry: {},
    exit: { stream: required<ManagedStream<string, never>>(), def: required<Deferred<number>>() },
    stages: [
      space.defineStage({
        name: 'wrapper',
        through: {
          response: {
            needs: { stream: required<ManagedStream<string, never>>(), def: required<Deferred<number>>() },
            provides: { stream: required<ManagedStream<string, never>>(), def: required<Deferred<number>>() },
          },
        },
        execute: async (facts, scope) => {
          const back = await scope.next(facts);
          const wrappedStream = scope.wrapStream(back.stream, async function* (inner, producer) {
            for await (const frame of producer.read(inner)) {
              if (frame.ok) yield { ok: true, value: `[${frame.value}]` };
            }
          });
          const wrappedDef = scope.wrapDeferred(back.def, async (inner, producer) => (await producer.read(inner)) * 2);
          return { ...back, stream: wrappedStream, def: wrappedDef };
        },
      }),
    ],
    ending: space.defineStage({
      name: 'origin',
      return: { provides: { stream: required<ManagedStream<string, never>>(), def: required<Deferred<number>>() } },
      execute: async (_facts, scope) => ({
        stream: scope.createStream<string>(async function* () {
          yield { ok: true, value: 'a' };
          yield { ok: true, value: 'b' };
        }),
        def: scope.createDeferred(async () => 21),
      }),
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  const answer = await call;
  const items: string[] = [];
  for await (const frame of host.read(answer.stream)) {
    if (frame.ok) items.push(frame.value);
  }
  expect(items).toEqual(['[a]', '[b]']);
  expect(await host.read(answer.def)).toBe(42);
  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('stage throw discards orphaned handles and late child answers and forwards pending/already-rejected child panics to waitUntil', async () => {
  type Rq = { branch: 'holder' | 'pending-ok' | 'pending-panic' | 'already-rejected' };
  type Rs = { ok: boolean; stream: ManagedStream<string, never> };
  const space = defineFacts<Rq, Rs>();
  const stageBoom = new Error('stage exploded');
  const pendingChildBoom = new Error('orphaned pending child panic');
  const alreadyRejectedBoom = new Error('orphaned already-rejected child panic');
  const lateGate = Promise.withResolvers<void>();
  const panicGate = Promise.withResolvers<void>();
  const drained: string[] = [];

  const entry = asEntry(space.compose('orphan-cleanup', {
    entry: { branch: required<Rq['branch']>() },
    exit: { ok: required<boolean>(), stream: optional<ManagedStream<string, never>>() },
    stages: [
      space.defineStage({
        name: 'parent',
        through: {
          request: { needs: { branch: required<Rq['branch']>() }, provides: { branch: required<Rq['branch']>() } },
          response: { needs: { ok: required<boolean>() } },
        },
        execute: async (facts, scope) => {
          // Own an untransferred wrapper stream.
          const raw = scope.createStream<string>(async function* () {
            yield { ok: true, value: 'wrapped-inner' };
            drained.push('inner');
          });
          scope.wrapStream(raw, async function* (inner, producer) {
            for await (const frame of producer.read(inner)) yield frame;
            drained.push('wrapper');
          });
          // Start 3 unawaited child calls: late-resolving with handle, pending panic, already-rejected panic!
          void scope.next({ ...facts, branch: 'pending-ok' });
          void scope.next({ ...facts, branch: 'pending-panic' });
          void scope.next({ ...facts, branch: 'already-rejected' });
          await flushMacrotask(); // Let 'already-rejected' reject BEFORE parent throws!
          throw stageBoom;
        },
      }),
    ],
    ending: space.defineStage({
      name: 'child',
      request: { needs: { branch: required<Rq['branch']>() } },
      return: { provides: { ok: required<boolean>(), stream: optional<ManagedStream<string, never>>() } },
      execute: async ({ branch }, scope) => {
        if (branch === 'already-rejected') throw alreadyRejectedBoom;
        if (branch === 'pending-panic') {
          await panicGate.promise;
          throw pendingChildBoom;
        }
        await lateGate.promise;
        return {
          ok: true,
          stream: scope.createStream<string>(async function* () {
            yield { ok: true, value: 'late' };
            drained.push('late-child');
          }),
        };
      },
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, { branch: 'holder' }, { services });
  await expect(call).rejects.toBe(stageBoom);
  lateGate.resolve();
  panicGate.resolve();
  host.abort(call).discard();
  host.close();
  await settle();
  expect(drained.sort()).toEqual(['inner', 'late-child', 'wrapper']);
  expect(errors).toContain(alreadyRejectedBoom);
  expect(errors).toContain(pendingChildBoom);
  expect(errors).toHaveLength(2);
});

it('queued stream read and opened deferred read complete after discard while subsequent read fails custody check', async () => {
  type Rs = { stream: ManagedStream<number, never>; def: Deferred<string> };
  const space = defineFacts<object, Rs>();
  const itemGate = Promise.withResolvers<void>();
  const defGate = Promise.withResolvers<string>();
  const seenInProducer: number[] = [];

  const entry = asEntry(space.compose('queued-after-discard', {
    entry: {},
    exit: { stream: required<ManagedStream<number, never>>(), def: required<Deferred<string>>() },
    stages: [],
    ending: space.defineStage({
      name: 'src',
      return: { provides: { stream: required<ManagedStream<number, never>>(), def: required<Deferred<string>>() } },
      execute: async (_facts, scope) => ({
        stream: scope.createStream<number>(async function* () {
          await itemGate.promise;
          seenInProducer.push(1);
          yield { ok: true, value: 1 };
          seenInProducer.push(2);
          yield { ok: true, value: 2 };
          seenInProducer.push(3);
        }),
        def: scope.createDeferred(async () => await defGate.promise),
      }),
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, {}, { services });
  const answer = await call;

  const cursor = host.read(answer.stream);
  const queuedRead = cursor.next();
  const openedDef = host.read(answer.def);

  // Discard call while queuedRead is still pending.
  host.discard(call);

  // Subsequent read from former holder fails custody check immediately.
  await expect(cursor.next()).rejects.toThrow('Cannot access a stream without custody');

  itemGate.resolve();
  defGate.resolve('deferred-ok');

  expect(await queuedRead).toEqual({ done: false, value: { ok: true, value: 1 } });
  expect(await openedDef).toBe('deferred-ok');
  host.close();
  await settle();
  expect(seenInProducer).toEqual([1, 2, 3]);
  expect(errors).toEqual([]);
});

it('parent cancellation propagates atomically to active and finished children and abort(settledCall) flips its signal without throwing', async () => {
  type Rq = { which: 'finished' | 'active-1' | 'active-2' | 'settled-explicit' };
  type Rs = { ok: boolean };
  const space = defineFacts<Rq, Rs>();
  const reason = new Error('parent-cancelled');
  const activeGate = Promise.withResolvers<void>();
  const signals = new Map<string, AbortSignal>();
  const listenerObservations: Array<{ readonly self: boolean; readonly peer: boolean; readonly reason: unknown }> = [];

  const entry = asEntry(space.compose('cancel-propagation', {
    entry: { which: required<Rq['which']>() },
    exit: { ok: required<boolean>() },
    stages: [
      space.defineStage({
        name: 'coordinator',
        through: {
          request: { needs: { which: required<Rq['which']>() }, provides: { which: required<Rq['which']>() } },
        },
        return: { provides: { ok: required<boolean>() } },
        execute: async (facts, scope) => {
          const finishedCall = scope.next({ ...facts, which: 'finished' });
          await finishedCall;
          scope.discard(finishedCall);

          const explicitCall = scope.next({ ...facts, which: 'settled-explicit' });
          await explicitCall;
          expect(signals.get('settled-explicit')!.aborted).toBe(false);
          // Explicit abort on an already-settled call does not throw and marks its signal aborted.
          const abortHandle = scope.abort(explicitCall, 'explicit-after-settle');
          expect(signals.get('settled-explicit')!.aborted).toBe(true);
          expect(signals.get('settled-explicit')!.reason).toBe('explicit-after-settle');
          // Repeated abort is idempotent and keeps first reason.
          scope.abort(explicitCall, 'second-reason');
          expect(signals.get('settled-explicit')!.reason).toBe('explicit-after-settle');
          abortHandle.discard();

          const active1 = scope.next({ ...facts, which: 'active-1' });
          const active2 = scope.next({ ...facts, which: 'active-2' });
          await flushMacrotask();

          const s1 = signals.get('active-1')!;
          const s2 = signals.get('active-2')!;
          s1.addEventListener('abort', () => {
            listenerObservations.push({ self: s1.aborted, peer: s2.aborted, reason: s2.reason });
          }, { once: true });
          s2.addEventListener('abort', () => {
            listenerObservations.push({ self: s2.aborted, peer: s1.aborted, reason: s1.reason });
          }, { once: true });

          await activeGate.promise;
          await Promise.all([active1, active2]);
          scope.discard(active1);
          scope.discard(active2);
          return { ok: true };
        },
      }),
    ],
    ending: space.defineStage({
      name: 'leaf',
      request: { needs: { which: required<Rq['which']>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ which }, scope) => {
        signals.set(which, scope.signal);
        if (which === 'active-1' || which === 'active-2') {
          await activeGate.promise;
        }
        return { ok: true };
      },
    }),
  }));

  const { host, services, abort, errors, settle } = hostFor({});
  const call = host.run(entry, { which: 'finished' }, { services });
  await flushMacrotask();
  await flushMacrotask();
  expect(signals.get('finished')!.aborted).toBe(false);

  // Trigger parent cancellation while active-1 and active-2 are live.
  abort(reason);
  expect(listenerObservations).toEqual([
    { self: true, peer: true, reason },
    { self: true, peer: true, reason },
  ]);
  expect(signals.get('finished')!.aborted).toBe(true);
  expect(signals.get('finished')!.reason).toBe(reason);

  activeGate.resolve();
  expect(await call).toEqual({ ok: true });
  host.abort(call).discard();
  host.close();
  await settle();
  expect(errors).toEqual([]);
});

it('cross-operation mutual thunks and homogeneous plugin target map validate synchronously at asEntry', async () => {
  type BaseRq = { route: string; value: number };
  type BaseRs = { output: number };
  const base = defineFacts<BaseRq, BaseRs>();
  type Plugin = Pipeline<{ readonly value: number }, { readonly output: number }>;

  const dispatch = base.defineStage({
    name: 'plugin-dispatch',
    request: { needs: { route: required<string>(), value: required<number>() } },
    into: { response: { needs: { output: required<number>() } } },
    execute: async (facts, scope) => {
      const target = scope.into[facts.route];
      if (!target) throw new Error(`missing:${facts.route}`);
      return await target(facts);
    },
  });

  const emptyEntry = asEntry(base.compose('empty-plugins', {
    entry: { route: required<string>(), value: required<number>() },
    exit: { output: required<number>() },
    stages: [],
    ending: dispatch,
    targets: {},
  }));
  const doublePlugin: Plugin = base.compose('double', {
    entry: { value: required<number>() },
    exit: { output: required<number>() },
    stages: [],
    ending: base.defineStage({
      name: 'double-end',
      request: { needs: { value: required<number>() } },
      return: { provides: { output: required<number>() } },
      execute: async ({ value }) => ({ output: value * 2 }),
    }),
  });
  const popEntry = asEntry(base.compose('pop-plugins', {
    entry: { route: required<string>(), value: required<number>() },
    exit: { output: required<number>() },
    stages: [],
    ending: dispatch,
    targets: { double: doublePlugin },
  }));

  const { host, services } = hostFor({});
  const c1 = host.run(emptyEntry, { route: 'double', value: 3 }, { services });
  await expect(c1).rejects.toThrow('missing:double');
  host.abort(c1).discard();

  const c2 = host.run(popEntry, { route: 'double', value: 3 }, { services });
  expect(await c2).toEqual({ output: 6 });
  host.abort(c2).discard();
  host.close();
});

it('space-free stages, extended spaces with inherited composite handles, and generic <Op> stage factories compose and run', async () => {
  type OpMap = {
    chat: { readonly req: string; readonly res: ManagedStream<string, never> };
    embed: { readonly req: string[]; readonly res: number[] };
  };
  type OpName = keyof OpMap;
  type Outcome<Op extends OpName> = { readonly kind: 'ok'; readonly stream?: ManagedStream<string, never>; readonly data: OpMap[Op]['res'] };

  const base = defineFacts<{ readonly tag: string }, { readonly status: number }>();
  const opSpace = <Op extends OpName>() => base.extend<
    { readonly payload: OpMap[Op]['req'] },
    { readonly outcome: Outcome<Op> }
  >({
    handles: { response: { outcome: [['stream']] } },
  });

  const tagStage = defineStage({
    name: 'tag-stage',
    through: {
      request: { needs: { tag: required<string>() }, provides: { tag: required<string>() } },
    },
    execute: async (facts, scope) => await scope.next({ ...facts, tag: `Floway:${facts.tag}` }),
  });

  const makePassthrough = <Op extends OpName>() => opSpace<Op>().defineStage({
    name: 'op-passthrough',
    through: {
      request: { needs: { payload: required<OpMap[Op]['req']>() } },
      response: { needs: { outcome: required<Outcome<Op>>() } },
    },
    execute: async (facts, scope) => await scope.next(facts),
  });

  const embedSpace = opSpace<'embed'>();
  const entry = asEntry(embedSpace.compose('embed-op', {
    entry: { tag: required<string>(), payload: required<string[]>() },
    exit: { status: required<number>(), outcome: required<Outcome<'embed'>>() },
    stages: [tagStage, makePassthrough<'embed'>()],
    ending: embedSpace.defineStage({
      name: 'embed-end',
      request: { needs: { tag: required<string>(), payload: required<string[]>() } },
      return: { provides: { status: required<number>(), outcome: required<Outcome<'embed'>>() } },
      execute: async ({ tag, payload }) => ({ status: 200, outcome: { kind: 'ok', data: [tag.length, payload.length] } }),
    }),
  }));

  const { host, services } = hostFor({});
  const call = host.run(entry, { tag: 'ok', payload: ['a', 'b'] }, { services });
  expect(await call).toEqual({ status: 200, outcome: { kind: 'ok', data: [9, 2] } });
  host.abort(call).discard();
  host.close();
});

it('same key name carries independent request and response types and values', async () => {
  type Rq = { data: string };
  type Rs = { data: number };
  const space = defineFacts<Rq, Rs>();
  let callerSawBefore = '';
  let callerSawAfter = '';

  const entry = asEntry(space.compose('separate-namespaces', {
    entry: { data: required<string>() },
    exit: { data: required<number>() },
    stages: [
      space.defineStage({
        name: 'caller',
        through: {
          request: { needs: { data: required<string>() } },
          response: { needs: { data: required<number>() } },
        },
        execute: async (facts, scope) => {
          callerSawBefore = facts.data;
          const back = await scope.next(facts);
          callerSawAfter = facts.data;
          return back;
        },
      }),
      space.defineStage({
        name: 'mutator',
        through: {
          request: { needs: { data: required<string>() }, provides: { data: required<string>() } },
        },
        execute: async (facts, scope) => await scope.next({ ...facts, data: `${facts.data}:mutated` }),
      }),
    ],
    ending: space.defineStage({
      name: 'end',
      request: { needs: { data: required<string>() } },
      return: { provides: { data: required<number>() } },
      execute: async ({ data }) => ({ data: data.length }),
    }),
  }));

  const { host, services } = hostFor({});
  const call = host.run(entry, { data: 'orig' }, { services });
  expect(await call).toEqual({ data: 'orig:mutated'.length });
  expect(callerSawBefore).toBe('orig');
  expect(callerSawAfter).toBe('orig');
  host.abort(call).discard();
  host.close();
});

it('active caller abandons pending and already-rejected unawaited calls, discarding late handles and forwarding panics to waitUntil while active', async () => {
  type Rq = { mode: 'start' | 'late-handle' | 'pending-panic' | 'already-rejected' };
  type Rs = { ok: boolean; stream: ManagedStream<number, never> };
  const space = defineFacts<Rq, Rs>();
  const lateGate = Promise.withResolvers<void>();
  const panicGate = Promise.withResolvers<void>();
  const continueCaller = Promise.withResolvers<void>();
  const pendingPanic = new Error('abandoned pending child exploded');
  const alreadyRejectedPanic = new Error('abandoned already-rejected child exploded');
  let lateStreamDrained = false;

  const entry = asEntry(space.compose('abandon-while-active', {
    entry: { mode: required<Rq['mode']>() },
    exit: { ok: required<boolean>(), stream: optional<ManagedStream<number, never>>() },
    stages: [
      space.defineStage({
        name: 'active-caller',
        through: {
          request: { needs: { mode: required<Rq['mode']>() }, provides: { mode: required<Rq['mode']>() } },
        },
        return: { provides: { ok: required<boolean>() } },
        execute: async (facts, scope) => {
          const lateCall = scope.next({ ...facts, mode: 'late-handle' });
          const pendingPanicCall = scope.next({ ...facts, mode: 'pending-panic' });
          const rejectedCall = scope.next({ ...facts, mode: 'already-rejected' });
          await flushMacrotask(); // rejectedCall is now already rejected and unawaited.

          scope.abort(lateCall, 'not-needed').discard();
          scope.abort(pendingPanicCall, 'not-needed').discard();
          scope.abort(rejectedCall, 'not-needed').discard();

          // Wait while caller is STILL ACTIVE so we verify panics reach waitUntil BEFORE caller exits!
          await continueCaller.promise;
          return { ok: true };
        },
      }),
    ],
    ending: space.defineStage({
      name: 'worker',
      request: { needs: { mode: required<Rq['mode']>() } },
      return: { provides: { ok: required<boolean>(), stream: optional<ManagedStream<number, never>>() } },
      execute: async ({ mode }, scope) => {
        if (mode === 'already-rejected') throw alreadyRejectedPanic;
        if (mode === 'pending-panic') {
          await panicGate.promise;
          throw pendingPanic;
        }
        await lateGate.promise;
        return {
          ok: true,
          stream: scope.createStream<number>(async function* () {
            yield { ok: true, value: 1 };
            lateStreamDrained = true;
          }),
        };
      },
    }),
  }));

  const { host, services, errors, settle } = hostFor({});
  const call = host.run(entry, { mode: 'start' }, { services });
  await flushMacrotask();
  await flushMacrotask();
  expect(errors).toEqual([alreadyRejectedPanic]);

  panicGate.resolve();
  lateGate.resolve();
  await flushMacrotask();
  await flushMacrotask();
  expect(errors).toEqual([alreadyRejectedPanic, pendingPanic]);
  expect(lateStreamDrained).toBe(true);

  continueCaller.resolve();
  expect(await call).toEqual({ ok: true });
  host.abort(call).discard();
  host.close();
  await settle();
});

it('enforces normal return accounting, canary preservation, aborted continuation forwarding, and 0-handle in-place return', async () => {
  type Action =
    | 'two-continuations'
    | 'pending-child'
    | 'rejected-child'
    | 'undiscarded-run'
    | 'drop-canary-forward-only'
    | 'drop-canary-live-handle'
    | 'invalid-in-place-zero-handles'
    | 'forward-aborted'
    | 'in-place-zero-handles';
  type Rq = { action: Action };
  type Rs = { ok: boolean; canary: string; stream: ManagedStream<number, never> };
  const space = defineFacts<Rq, Rs>();
  const subEntry = asEntry(defineFacts<object, { ok: boolean }>().compose('sub-noop', {
    entry: {},
    exit: { ok: required<boolean>() },
    stages: [],
    ending: defineFacts<object, { ok: boolean }>().defineStage({
      name: 'sub-end',
      return: { provides: { ok: required<boolean>() } },
      execute: async () => ({ ok: true }),
    }),
  }));

  const runAction = async (action: Action) => {
    const pendingGate = Promise.withResolvers<void>();
    const hasReturn = action !== 'drop-canary-forward-only';
    const middle = hasReturn
      ? space.defineStage({
          name: 'middle',
          through: {
            request: { needs: { action: required<Action>() } },
            response: { needs: { ok: required<boolean>() } },
          },
          return: { provides: { ok: required<boolean>() } },
          execute: async (facts, scope) => {
            if (action === 'two-continuations') {
              await scope.next(facts);
              return await scope.next(facts);
            }
            if (action === 'pending-child') {
              void scope.next(facts);
              return { ok: true };
            }
            if (action === 'rejected-child') {
              const c = scope.next(facts);
              await c.catch(() => undefined);
              return { ok: true };
            }
            if (action === 'undiscarded-run') {
              await scope.run(subEntry, {}, { services: {} });
              return { ok: true };
            }
            if (action === 'drop-canary-live-handle') {
              await scope.next(facts);
              // Sole continuation STILL holds a live stream -> dropping canary / in-place return MUST panic!
              return { ok: true };
            }
            if (action === 'invalid-in-place-zero-handles') {
              await scope.next(facts);
              return { bogus: 1 } as never;
            }
            if (action === 'forward-aborted') {
              const c = scope.next(facts);
              const back = await c;
              scope.abort(c, 'aborted-but-forwarded');
              return back;
            }
            // in-place-zero-handles
            await scope.next(facts);
            return { ok: false };
          },
        })
      : space.defineStage({
          name: 'middle-forward-only',
          through: {
            request: { needs: { action: required<Action>() } },
            response: { needs: { ok: required<boolean>() } },
          },
          execute: async (facts, scope) => {
            const back = await scope.next(facts);
            // Drop the undeclared `canary` key on a forwarding-only stage!
            return { ok: back.ok } as never;
          },
        });

    const end = space.defineStage({
      name: 'end',
      request: { needs: { action: required<Action>() } },
      return: {
        provides: {
          ok: required<boolean>(),
          canary: optional<string>(),
          stream: optional<ManagedStream<number, never>>(),
        },
      },
      execute: async ({ action: a }, scope) => {
        if (a === 'pending-child') {
          await pendingGate.promise;
          return { ok: true };
        }
        if (a === 'rejected-child') throw new Error('child-boom');
        if (a === 'drop-canary-live-handle') {
          return {
            ok: true,
            canary: 'secret-canary',
            stream: scope.createStream<number>(async function* () { yield { ok: true, value: 1 }; }),
          };
        }
        return { ok: true, canary: 'secret-canary' };
      },
    });

    const entry = asEntry(space.compose(`acct-${action}`, {
      entry: { action: required<Action>() },
      exit: {
        ok: required<boolean>(),
        canary: optional<string>(),
        stream: optional<ManagedStream<number, never>>(),
      },
      stages: [middle],
      ending: end,
    }));

    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, { action }, { services });
    return { call, host, errors, settle, release: () => pendingGate.resolve() };
  };

  for (const [action, expected] of [
    ['two-continuations', 'returned with 2 undiscarded continuation(s)'],
    ['pending-child', 'returned with 1 undiscarded pending child call(s)'],
    ['rejected-child', 'returned with 1 undiscarded rejected child call(s)'],
    ['undiscarded-run', 'returned with 1 undiscarded sub-request run(s)'],
    ['drop-canary-forward-only', 'removed or changed undeclared "canary"'],
    ['drop-canary-live-handle', 'removed or changed undeclared "canary"'],
    ['invalid-in-place-zero-handles', 'is missing "ok"'],
  ] as const) {
    const r = await runAction(action);
    await expect(r.call).rejects.toThrow(expected);
    r.release();
    r.host.abort(r.call).discard();
    r.host.close();
    await r.settle();
    expect(r.errors).toEqual([]);
  }

  // Forwarding a single aborted continuation intact succeeds without discard().
  {
    const r = await runAction('forward-aborted');
    expect(await r.call).toEqual({ ok: true, canary: 'secret-canary' });
    r.host.abort(r.call).discard();
    r.host.close();
    await r.settle();
    expect(r.errors).toEqual([]);
  }

  // Returning declared in-place `return` after a single fulfilled 0-handle continuation succeeds.
  {
    const r = await runAction('in-place-zero-handles');
    expect(await r.call).toEqual({ ok: false });
    r.host.abort(r.call).discard();
    r.host.close();
    await r.settle();
    expect(r.errors).toEqual([]);
  }
});

it('enforces stream cursor, Err auto-drain, cursor.discard() idempotency vs strict scope.discard(handle), and non-force-driven panic', async () => {
  type Rs = { body: ManagedStream<number, string>; def: Deferred<number> };
  const space = defineFacts<object, Rs>();

  // 1. Early `for await` break with try/finally cursor.discard(), plus cursor.discard() idempotency
  //    and strict scope.discard(handle) rejecting double-discard and post-read deferred discard.
  {
    const entry = asEntry(space.compose('break-cleanup-and-strict-discard', {
      entry: {},
      exit: { body: required<ManagedStream<number, string>>(), def: required<Deferred<number>>() },
      stages: [],
      ending: space.defineStage({
        name: 'src',
        return: { provides: { body: required<ManagedStream<number, string>>(), def: required<Deferred<number>>() } },
        execute: async (_f, scope) => ({
          body: scope.createStream<number, string>(async function* () {
            yield { ok: true, value: 1 };
            yield { ok: true, value: 2 };
          }),
          def: scope.createDeferred(async () => 7),
        }),
      }),
    }));

    const { host, services, errors, settle } = hostFor({});
    const call = host.run(entry, {}, { services });
    const { body, def } = await call;
    const cursor = host.read(body);
    let finallyRan = false;
    try {
      for await (const frame of cursor) {
        expect(frame).toEqual({ ok: true, value: 1 });
        break;
      }
    } finally {
      finallyRan = true;
      cursor.discard();
      expect(() => cursor.discard()).not.toThrow();
    }
    expect(finallyRan).toBe(true);
    expect(() => host.discard(body)).toThrow('Cannot access a stream without custody');

    expect(await host.read(def)).toBe(7);
    expect(() => host.discard(def)).toThrow('Cannot access a deferred without custody');

    host.abort(call).discard();
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 2. Terminal Err + immediate cursor.discard() starts drain right away, while
  //    continuing next() after Err on a well-behaved generator reaches native done.
  {
    let immediateDrainStarted = false;
    const errEntry = asEntry(space.compose('err-immediate-drain', {
      entry: {},
      exit: { body: required<ManagedStream<number, string>>() },
      stages: [],
      ending: space.defineStage({
        name: 'src',
        return: { provides: { body: required<ManagedStream<number, string>>() } },
        execute: async (_f, scope) => ({
          body: scope.createStream<number, string>(async function* () {
            yield { ok: false, error: 'expected' };
            immediateDrainStarted = true;
          }),
        }),
      }),
    }));

    const { host, services, errors, settle } = hostFor({});
    const call = host.run(errEntry, {}, { services });
    const { body } = await call;
    const cursor = host.read(body);
    expect(await cursor.next()).toEqual({ done: false, value: { ok: false, error: 'expected' } });
    expect(immediateDrainStarted).toBe(false);
    cursor.discard();
    await settle();
    expect(immediateDrainStarted).toBe(true);
    host.abort(call).discard();

    const callDone = host.run(errEntry, {}, { services });
    const { body: bodyDone } = await callDone;
    const cursorDone = host.read(bodyDone);
    expect(await cursorDone.next()).toEqual({ done: false, value: { ok: false, error: 'expected' } });
    expect(await cursorDone.next()).toEqual({ done: true, value: undefined });
    host.abort(callDone).discard();
    host.close();
    expect(errors).toEqual([]);
  }

  // 3. Yield after Err panics and never force-drives the panicked generator's finally/next.
  {
    const execution: string[] = [];
    const illegalEntry = asEntry(space.compose('yield-after-err', {
      entry: {},
      exit: { body: required<ManagedStream<number, string>>() },
      stages: [],
      ending: space.defineStage({
        name: 'src',
        return: { provides: { body: required<ManagedStream<number, string>>() } },
        execute: async (_f, scope) => ({
          body: scope.createStream<number, string>(async function* () {
            try {
              yield { ok: false, error: 'expected' };
              yield { ok: true, value: 99 };
              execution.push('after-illegal-yield');
            } finally {
              execution.push('finally-ran');
            }
          }),
        }),
      }),
    }));

    const { host, services, errors, settle } = hostFor({});
    const call = host.run(illegalEntry, {}, { services });
    const { body } = await call;
    const cursor = host.read(body);
    expect(await cursor.next()).toEqual({ done: false, value: { ok: false, error: 'expected' } });
    const illegal = cursor.next();
    const queued = cursor.next();
    await expect(illegal).rejects.toThrow('yielded after Err');
    await expect(queued).rejects.toThrow('yielded after Err');
    expect(() => cursor.discard()).not.toThrow();
    host.discard(call);
    host.close();
    await settle();
    expect(execution).toEqual([]);
    expect(errors).toEqual([]);
  }

  // 4. Leaving `for await` on an Ok frame without discarding triggers leak panic at holder exit.
  {
    const leakEntry = asEntry(space.compose('ok-frame-leak', {
      entry: {},
      exit: { body: required<ManagedStream<number, string>>() },
      stages: [],
      ending: space.defineStage({
        name: 'src',
        return: { provides: { body: required<ManagedStream<number, string>>() } },
        execute: async (_f, scope) => ({
          body: scope.createStream<number, string>(async function* () {
            yield { ok: true, value: 1 };
            yield { ok: true, value: 2 };
          }),
        }),
      }),
    }));
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(leakEntry, {}, { services });
    const { body } = await call;
    for await (const frame of host.read(body)) {
      expect(frame).toEqual({ ok: true, value: 1 });
      break;
    }
    expect(() => host.close()).toThrow('HostScope closed with 1 undiscarded run(s) and 1 leaked handle(s)');
    await settle();
    expect(errors).toEqual([]);
  }
});

it('HostScope and scope.run enforce checkEntry, checkExit, explicit services, pre-header abort, and abandoned root run panic routing', async () => {
  interface SubSvc { readonly label: string }
  const subSpace = defineFacts<{ query: string }, { reply: string; stream: ManagedStream<string, never> }, SubSvc>();
  const subEntry = asEntry(subSpace.compose('sub', {
    entry: { query: required<string>() },
    exit: { reply: required<string>(), stream: required<ManagedStream<string, never>>() },
    stages: [],
    ending: subSpace.defineStage({
      name: 'sub-end',
      request: { needs: { query: required<string>() } },
      return: { provides: { reply: required<string>(), stream: required<ManagedStream<string, never>>() } },
      execute: async ({ query }, scope) => ({
        reply: `${scope.services.label}:${query}`,
        stream: scope.createStream<string>(async function* () { yield { ok: true, value: query }; }),
      }),
    }),
  }));

  // 1. Explicit { services }, checkEntry, single-handle discard, and scope.run isolation.
  {
    const { host, errors, settle } = hostFor({});
    expect(() => host.run(subEntry, { query: 'q' }, undefined as never)).toThrow('Expected explicit { services }');
    expect(() => host.run(subEntry, { query: 'q' }, {} as never)).toThrow('Expected explicit { services }');
    expect(() => host.run(subEntry, { query: 'q', extra: 1 } as never, { services: { label: 'a' } })).toThrow('received undeclared "extra"');
    expect(() => host.run(subEntry, {} as never, { services: { label: 'a' } })).toThrow('is missing "query"');

    const call = host.run(subEntry, { query: 'ok' }, { services: { label: 'root' } });
    const answer = await call;
    expect(answer.reply).toBe('root:ok');
    host.discard(answer.stream);
    host.abort(call).discard();

    // Happy-path scope.run inside a stage enforces explicit isolated { services } and handle custody.
    interface ParentSvc { readonly parentTag: string }
    const parentSpace = defineFacts<{ query: string }, { summary: string }, ParentSvc>();
    const parentEntry = asEntry(parentSpace.compose('parent-sub-run', {
      entry: { query: required<string>() },
      exit: { summary: required<string>() },
      stages: [],
      ending: parentSpace.defineStage({
        name: 'parent-end',
        request: { needs: { query: required<string>() } },
        return: { provides: { summary: required<string>() } },
        execute: async ({ query }, scope) => {
          const subSvc: SubSvc = { label: `sub-from-${scope.services.parentTag}` };
          const subCall = scope.run(subEntry, { query }, { services: subSvc });
          const subAnswer = await subCall;
          const chunks: string[] = [];
          for await (const frame of scope.read(subAnswer.stream)) {
            if (frame.ok) chunks.push(frame.value);
          }
          scope.abort(subCall).discard();
          return { summary: `${subAnswer.reply}|${chunks.join(',')}` };
        },
      }),
    }));
    const parentCall = host.run(parentEntry, { query: 'nested' }, { services: { parentTag: 'outer' } });
    expect(await parentCall).toEqual({ summary: 'sub-from-outer:nested|nested' });
    host.abort(parentCall).discard();

    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 2. Pre-header panic reaches host -> host aborts call & discards -> clean close with 0 waitUntil errors.
  {
    const preHeaderBoom = new Error('pre-header panic');
    let stageSignal: AbortSignal | undefined;
    const failEntry = asEntry(defineFacts<object, { ok: boolean }>().compose('pre-header-fail', {
      entry: {},
      exit: { ok: required<boolean>() },
      stages: [],
      ending: defineFacts<object, { ok: boolean }>().defineStage({
        name: 'fail',
        return: { provides: { ok: required<boolean>() } },
        execute: async (_f, scope) => {
          stageSignal = scope.signal;
          throw preHeaderBoom;
        },
      }),
    }));
    const { host, services, errors, settle } = hostFor({});
    const call = host.run(failEntry, {}, { services });
    await expect(call).rejects.toBe(preHeaderBoom);
    host.abort(call, 'pre-header-panic').discard();
    expect(stageSignal!.aborted).toBe(true);
    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 3. Discarded pending AND already-rejected unawaited root runs route original panics directly to waitUntil.
  {
    const pendingRootBoom = new Error('pending root panic');
    const rejectedRootBoom = new Error('already-rejected root panic');
    const gate = Promise.withResolvers<void>();
    const panicSpace = defineFacts<{ immediate: boolean }, { ok: boolean }>();
    const panicEntry = asEntry(panicSpace.compose('panic-root', {
      entry: { immediate: required<boolean>() },
      exit: { ok: required<boolean>() },
      stages: [],
      ending: panicSpace.defineStage({
        name: 'panic-end',
        request: { needs: { immediate: required<boolean>() } },
        return: { provides: { ok: required<boolean>() } },
        execute: async ({ immediate }) => {
          if (immediate) throw rejectedRootBoom;
          await gate.promise;
          throw pendingRootBoom;
        },
      }),
    }));

    const { host, services, errors, settle } = hostFor({});
    const pendingCall = host.run(panicEntry, { immediate: false }, { services });
    const rejectedCall = host.run(panicEntry, { immediate: true }, { services });
    await flushMacrotask();

    host.abort(pendingCall, 'client-gone').discard();
    host.abort(rejectedCall, 'client-gone').discard();
    gate.resolve();
    await settle();
    expect(errors).toContain(rejectedRootBoom);
    expect(errors).toContain(pendingRootBoom);
    expect(errors).toHaveLength(2);
    expect(() => host.close()).not.toThrow();
  }
});

it('deep-freezes and catches undeclared handles in test mode while skipping deep-freeze and getters in production mode', async () => {
  // Test mode: undeclared nested handle throws loudly.
  const testSpace = defineFacts<object, { opaque: { readonly hidden: ManagedStream<number, never> } }>();
  const testEntry = asEntry(testSpace.compose('test-undeclared', {
    entry: {},
    exit: { opaque: required<{ readonly hidden: ManagedStream<number, never> }>() },
    stages: [],
    ending: testSpace.defineStage({
      name: 'emit',
      return: { provides: { opaque: required<{ readonly hidden: ManagedStream<number, never> }>() } },
      execute: async (_f, scope) => ({
        opaque: { hidden: scope.createStream<number>(async function* () { yield { ok: true, value: 1 }; }) },
      }),
    }),
  }));
  const hTest = hostFor({});
  const cTest = hTest.host.run(testEntry, {}, { services: hTest.services });
  await expect(cTest).rejects.toThrow('undeclared pipeline handle');
  hTest.host.abort(cTest).discard();
  hTest.host.close();
  await hTest.settle();

  // Production mode: cached at module load, skips freezing and never executes getters on opaque objects.
  const prevVitest = process.env.VITEST;
  vi.resetModules();
  delete process.env.VITEST;
  try {
    const prod = await import('../src/index.ts');
    process.env.VITEST = 'true';
    let getterInvoked = false;
    const prodSpace = prod.defineFacts<object, { http: { readonly body: ManagedStream<number, never> }; opaque: object }>({
      handles: { response: { http: [['body']] } },
    });
    const prodEntry = prod.asEntry(prodSpace.compose('prod-o1', {
      entry: {},
      exit: {
        http: prod.required<{ readonly body: ManagedStream<number, never> }>(),
        opaque: prod.required<object>(),
      },
      stages: [],
      ending: prodSpace.defineStage({
        name: 'prod-emit',
        return: {
          provides: {
            http: prod.required<{ readonly body: ManagedStream<number, never> }>(),
            opaque: prod.required<object>(),
          },
        },
        execute: async (_f, scope) => {
          const opaque = {};
          Object.defineProperty(opaque, 'boom', {
            enumerable: true,
            get() {
              getterInvoked = true;
              throw new Error('getter must not execute in production');
            },
          });
          return {
            http: { body: scope.createStream<number>(async function* () { yield { ok: true, value: 42 }; }) },
            opaque,
          };
        },
      }),
    }));
    const controller = new AbortController();
    const bg: Promise<unknown>[] = [];
    const host = prod.createHostScope({ signal: controller.signal, waitUntil: work => { bg.push(work); } });
    const call = host.run(prodEntry, {}, { services: {} });
    const answer = await call;
    expect(Object.isFrozen(answer)).toBe(false);
    expect(getterInvoked).toBe(false);
    const cur = host.read(answer.http.body);
    expect(await cur.next()).toEqual({ done: false, value: { ok: true, value: 42 } });
    expect((await cur.next()).done).toBe(true);
    host.abort(call).discard();
    host.close();
    await Promise.all(bg);
    expect(getterInvoked).toBe(false);
  } finally {
    if (prevVitest === undefined) delete process.env.VITEST;
    else process.env.VITEST = prevVitest;
    vi.resetModules();
  }
});

it('enforces runtime checkExit on host.run and scope.run and rejects missing or invalid services on scope.run', async () => {
  type Rq = { mode: 'missing' | 'extra' | 'valid' };
  type Rs = { ok: boolean };
  const space = defineFacts<Rq, Rs>();

  // Return an object missing a required exit key or carrying an undeclared extra key
  // so checkExit rejects the exit boundary on both host.run and scope.run.
  const badChildEntry = asEntry(space.compose('bad-exit-child', {
    entry: { mode: required<'missing' | 'extra' | 'valid'>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: space.defineStage({
      name: 'leaf',
      request: { needs: { mode: required<'missing' | 'extra' | 'valid'>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ mode }) => {
        if (mode === 'missing') return {} as unknown as Rs;
        if (mode === 'extra') return { ok: true, undeclared: 'leak' } as unknown as Rs;
        return { ok: true };
      },
    }),
  }));

  // 1. Direct host.run rejects missing required exit key and undeclared extra exit key.
  {
    const { host, services, errors, settle } = hostFor({});
    const missingCall = host.run(badChildEntry, { mode: 'missing' }, { services });
    await expect(missingCall).rejects.toThrow('is missing "ok"');
    host.abort(missingCall).discard();

    const extraCall = host.run(badChildEntry, { mode: 'extra' }, { services });
    await expect(extraCall).rejects.toThrow('returned undeclared "undeclared"');
    host.abort(extraCall).discard();

    host.close();
    await settle();
    expect(errors).toEqual([]);
  }

  // 2. Nested scope.run rejects missing/extra exit keys and missing/invalid { services }.
  const parentSpace = defineFacts<{ action: 'missing' | 'extra' | 'no-options' | 'no-services' | 'null-services' }, { ok: boolean }>();
  const parentEntry = asEntry(parentSpace.compose('parent-check-exit', {
    entry: { action: required<'missing' | 'extra' | 'no-options' | 'no-services' | 'null-services'>() },
    exit: { ok: required<boolean>() },
    stages: [],
    ending: parentSpace.defineStage({
      name: 'invoke-child',
      request: { needs: { action: required<'missing' | 'extra' | 'no-options' | 'no-services' | 'null-services'>() } },
      return: { provides: { ok: required<boolean>() } },
      execute: async ({ action }, scope) => {
        if (action === 'no-options') {
          return await scope.run(badChildEntry, { mode: 'valid' }, undefined as never);
        }
        if (action === 'no-services') {
          return await scope.run(badChildEntry, { mode: 'valid' }, {} as never);
        }
        if (action === 'null-services') {
          return await scope.run(badChildEntry, { mode: 'valid' }, { services: null } as never);
        }
        const child = scope.run(badChildEntry, { mode: action }, { services: {} });
        try {
          return await child;
        } finally {
          scope.discard(child);
        }
      },
    }),
  }));

  {
    const { host, services, errors, settle } = hostFor({});

    const scopedMissing = host.run(parentEntry, { action: 'missing' }, { services });
    await expect(scopedMissing).rejects.toThrow('is missing "ok"');
    host.abort(scopedMissing).discard();

    const scopedExtra = host.run(parentEntry, { action: 'extra' }, { services });
    await expect(scopedExtra).rejects.toThrow('returned undeclared "undeclared"');
    host.abort(scopedExtra).discard();

    for (const action of ['no-options', 'no-services', 'null-services'] as const) {
      const invalidServicesCall = host.run(parentEntry, { action }, { services });
      await expect(invalidServicesCall).rejects.toThrow('Expected explicit { services } for pipeline run');
      host.abort(invalidServicesCall).discard();
    }

    host.close();
    await settle();
    expect(errors).toEqual([]);
  }
});
