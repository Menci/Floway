import { describe, expect, it } from 'vitest';

import {
  asEntry,
  createHostScope,
  defineFacts,
  err,
  ok,
  required,
} from '../src/index.ts';
import type { BackgroundErrorContext, ManagedStream } from '../src/index.ts';

describe('Floway ManagedStream and StreamCursor semantics', () => {
  it('collects incrementally, discards remaining source early to return a scalar while drain runs, and converts live stream panic to stage panic', async () => {
    const space = defineFacts<
      { mode: 'early-discard' | 'live-panic' },
      { stream: ManagedStream<string, string>; text: string }
    >();

    const livePanic = new Error('live-stream-boom');
    let sourceDrained = false;
    let sourceYieldedAfterLimit = 0;

    const collector = space.defineStage({
      name: 'collector',
      through: {
        response: {
          needs: { stream: required },
          consumes: ['stream'],
          provides: { text: required },
        },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        const { stream, ...rest } = res;
        const cursor = scope.read(stream);
        const collected: string[] = [];
        try {
          for await (const item of cursor) {
            if (!item.ok) break;
            collected.push(item.value);
            if (collected.length === 2) {
              cursor.discard();
              break;
            }
          }
        } finally {
          cursor.discard();
        }
        return { ...rest, text: collected.join('') };
      },
    });

    const producer = space.defineStage({
      name: 'source',
      request: { needs: { mode: required } },
      return: { stream: required },
      execute: async (facts, scope) => ({
        stream: scope.createStream(async function* () {
          try {
            yield ok('A');
            if (facts.mode === 'live-panic') throw livePanic;
            yield ok('B');
            sourceYieldedAfterLimit += 1;
            yield ok('C');
            sourceYieldedAfterLimit += 1;
            yield ok('D');
          } finally {
            sourceDrained = true;
          }
        }),
      }),
    });

    const entry = asEntry(space.compose({
      entry: { mode: required },
      exit: { text: required },
      stages: [collector],
      ending: producer,
    }));

    // 1. Early discard returns scalar while background drain pulls the remaining frames and runs finally.
    const bg: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, strict: true });
    const call1 = host1.run(entry, { mode: 'early-discard' }, { services: {} });
    expect(await call1).toEqual({ text: 'AB' });
    host1.abort(call1).discard();
    host1.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(sourceDrained).toBe(true);
    expect(sourceYieldedAfterLimit).toBe(2);

    // 2. Live stream panic converts directly into a stage panic.
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const call2 = host2.run(entry, { mode: 'live-panic' }, { services: {} });
    await expect(call2).rejects.toBe(livePanic);
    host2.abort(call2).discard();
    host2.close();
  });

  it('folds multi-round ReAct calls inside a stream producer using polymorphic next, enforces producer child call discard, and propagates round-2 panics as stream panics', async () => {
    const space = defineFacts<
      { round: number; mode: 'ok' | 'round2-panic' | 'forget-discard' },
      { stream: ManagedStream<string, never> }
    >();

    const round2Panic = new Error('round2-upstream-panic');

    const hostedTools = space.defineStage({
      name: 'hosted-tools',
      through: {
        request: { needs: { round: required, mode: required }, provides: { round: required } },
        response: { needs: { stream: required }, provides: { stream: required } },
      },
      execute: async (facts, scope) => {
        const round1 = await scope.next(facts);
        const folded = scope.wrapStream(round1.stream, async function* (cursor, producer) {
          let needRound2 = false;
          for await (const item of cursor) {
            if (!item.ok) { yield item; return; }
            if (item.value === 'TOOL_CALL') {
              needRound2 = true;
              continue;
            }
            yield item;
          }

          if (needRound2) {
            const call2 = producer.next({ ...facts, round: 2 });
            try {
              const res2 = await call2;
              for await (const item2 of producer.read(res2.stream)) {
                yield item2;
              }
            } finally {
              if (facts.mode !== 'forget-discard') {
                producer.abort(call2).discard();
              }
            }
          }
        });
        return { ...round1, stream: folded };
      },
    });

    const upstream = space.defineStage({
      name: 'upstream',
      request: { needs: { round: required, mode: required } },
      return: { stream: required },
      execute: async (facts, scope) => {
        if (facts.round === 2 && facts.mode === 'round2-panic') {
          throw round2Panic;
        }
        return {
          stream: scope.createStream(async function* () {
            if (facts.round === 1) {
              yield ok('r1-part');
              yield ok('TOOL_CALL');
            } else {
              yield ok('r2-final');
            }
          }),
        };
      },
    });

    const entry = asEntry(space.compose({
      entry: { round: required, mode: required },
      exit: { stream: required },
      stages: [hostedTools],
      ending: upstream,
    }));

    // 1. Clean 2-round fold.
    const hostOk = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const callOk = hostOk.run(entry, { round: 1, mode: 'ok' }, { services: {} });
    const resOk = await callOk;
    const chunks: string[] = [];
    for await (const item of hostOk.read(resOk.stream)) {
      if (item.ok) chunks.push(item.value);
    }
    hostOk.abort(callOk).discard();
    hostOk.close();
    expect(chunks).toEqual(['r1-part', 'r2-final']);

    // 2. Round-2 child panic propagates as a stream panic.
    const hostPanic = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const callPanic = hostPanic.run(entry, { round: 1, mode: 'round2-panic' }, { services: {} });
    const resPanic = await callPanic;
    const cursorPanic = hostPanic.read(resPanic.stream);
    expect(await cursorPanic.next()).toEqual({ done: false, value: ok('r1-part') });
    await expect(cursorPanic.next()).rejects.toBe(round2Panic);
    hostPanic.abort(callPanic).discard();
    hostPanic.close();

    // 3. Forgetting to discard producer child call triggers leak panic at stream completion.
    const bgLeak: Promise<unknown>[] = [];
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgLeak.push(p); }, strict: true });
    const callLeak = hostLeak.run(entry, { round: 1, mode: 'forget-discard' }, { services: {} });
    const resLeak = await callLeak;
    const cursorLeak = hostLeak.read(resLeak.stream);
    expect(await cursorLeak.next()).toEqual({ done: false, value: ok('r1-part') });
    expect(await cursorLeak.next()).toEqual({ done: false, value: ok('r2-final') });
    await expect(cursorLeak.next()).rejects.toThrow(/undiscarded child call/);
    hostLeak.abort(callLeak).discard();
    hostLeak.close();
    await Promise.allSettled(bgLeak);

    // 4. Polymorphic `producer.into` inside a stream producer.
    const intoSpace = defineFacts<{ seed: string }, { stream: ManagedStream<string, never> }>();
    const targetPipe = intoSpace.compose({
      entry: { seed: required },
      exit: { stream: required },
      ending: intoSpace.defineStage({
        name: 'into-target',
        request: { needs: { seed: required } },
        return: { stream: required },
        execute: async (facts, scope) => ({
          stream: scope.createStream(async function* () {
            yield ok(`target:${facts.seed}`);
          }),
        }),
      }),
    });
    const intoProducerEntry = asEntry(intoSpace.compose({
      entry: { seed: required },
      exit: { stream: required },
      ending: intoSpace.defineStage({
        name: 'into-producer-stage',
        request: { needs: { seed: required } },
        return: { stream: required },
        into: {
          branch: {
            request: { provides: { seed: required } },
            response: { needs: { stream: required } },
          },
        },
        execute: async (facts, scope) => ({
          stream: scope.createStream(async function* (producer) {
            yield ok(`head:${facts.seed}`);
            const subCall = producer.into.branch({ seed: `${facts.seed}+1` });
            try {
              const subRes = await subCall;
              for await (const item of producer.read(subRes.stream)) {
                yield item;
              }
            } finally {
              producer.abort(subCall).discard();
            }
          }),
        }),
      }),
      targets: { branch: targetPipe },
    }));

    const hostInto = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const callInto = hostInto.run(intoProducerEntry, { seed: 'A' }, { services: {} });
    const resInto = await callInto;
    const intoChunks: string[] = [];
    for await (const item of hostInto.read(resInto.stream)) {
      if (item.ok) intoChunks.push(item.value);
    }
    hostInto.abort(callInto).discard();
    hostInto.close();
    expect(intoChunks).toEqual(['head:A', 'target:A+1']);
  });

  it('drains guard tail after yield Err -> cursor.discard() when encoder returns normally on terminal Err', async () => {
    const space = defineFacts<Record<never, never>, { stream: ManagedStream<string, string> }>();
    const trace: string[] = [];

    const encoder = space.defineStage({
      name: 'encoder',
      through: {
        response: { needs: { stream: required }, provides: { stream: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        const encoded = scope.wrapStream(res.stream, async function* (cursor) {
          for await (const item of cursor) {
            if (!item.ok) {
              yield ok(`ERR_BYTES:${item.error}`);
              // Return normally without calling cursor.discard(); holder exit drains guard tail.
              return;
            }
            yield ok(`DATA:${item.value}`);
          }
        });
        return { ...res, stream: encoded };
      },
    });

    const guard = space.defineStage({
      name: 'guard',
      through: {
        response: { needs: { stream: required }, provides: { stream: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        const guarded = scope.wrapStream(res.stream, async function* (cursor) {
          try {
            for await (const item of cursor) {
              if (!item.ok) { yield item; return; }
              if (item.value === 'BAD') {
                yield err('bad-frame');
                trace.push('guard-resumed-after-yield-err');
                cursor.discard();
                return;
              }
              yield item;
            }
          } finally {
            trace.push('guard-finally');
          }
        });
        return { ...res, stream: guarded };
      },
    });

    const source = space.defineStage({
      name: 'source',
      return: { stream: required },
      execute: async (_facts, scope) => ({
        stream: scope.createStream(async function* () {
          try {
            yield ok('good');
            yield ok('BAD');
            yield ok('tail-1');
          } finally {
            trace.push('source-finally');
          }
        }),
      }),
    });

    const entry = asEntry(space.compose({
      entry: {},
      exit: { stream: required },
      stages: [encoder, guard],
      ending: source,
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, strict: true });
    const call = host.run(entry, {}, { services: {} });
    const res = await call;

    const output: string[] = [];
    const cursor = host.read(res.stream);
    for await (const item of cursor) {
      expect(item.ok).toBe(true);
      if (item.ok) output.push(item.value);
    }
    // Host observes native done, invokes abort(call).discard(), and closes root scope cleanly.
    host.abort(call).discard();
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(output).toEqual(['DATA:good', 'ERR_BYTES:bad-frame']);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(trace).toEqual(['guard-resumed-after-yield-err', 'guard-finally', 'source-finally']);
  });

  it('delivers background drain panic to waitUntil and onBackgroundError with original error while client delivery succeeds', async () => {
    const space = defineFacts<Record<never, never>, { stream: ManagedStream<number, never>; scalar: number }>();
    const cause = new Error('tcp-reset');
    const drainBoom = new Error('background-drain-panic', { cause });

    const discarder = space.defineStage({
      name: 'discarder',
      through: {
        response: { needs: { stream: required }, consumes: ['stream'], provides: { scalar: required } },
      },
      execute: async (facts, scope) => {
        const res = await scope.next(facts);
        const { stream, ...rest } = res;
        const cursor = scope.read(stream);
        const first = await cursor.next();
        cursor.discard();
        return { ...rest, scalar: !first.done && first.value.ok ? first.value.value : -1 };
      },
    });

    const source = space.defineStage({
      name: 'source',
      return: { stream: required },
      execute: async (_facts, scope) => ({
        stream: scope.createStream(async function* () {
          yield ok(10);
          throw drainBoom;
        }),
      }),
    });

    const entry = asEntry(space.compose({
      entry: {},
      exit: { scalar: required },
      stages: [discarder],
      ending: source,
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; context: BackgroundErrorContext }> = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      strict: true,
      onBackgroundError: (error, context) => { bgErrors.push({ error, context }); },
    });

    const call = host.run(entry, {}, { services: {} });
    expect(await call).toEqual({ scalar: 10 });
    host.abort(call).discard();
    host.close();

    const settled = await Promise.allSettled(bg);
    expect(settled).toEqual([{ status: 'rejected', reason: drainBoom }]);
    expect(bgErrors.some(e => e.error === drainBoom && (e.error as Error).cause === cause && e.context === 'stream-drain')).toBe(true);
  });

  it('delivers queued cursor.next() reads normally after discard, drains afterward, and fails subsequent reads on custody', async () => {
    const space = defineFacts<Record<never, never>, { stream: ManagedStream<number, never> }>();
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const pulled: number[] = [];
    let drained = false;

    const source = space.defineStage({
      name: 'queued-source',
      return: { stream: required },
      execute: async (_facts, scope) => ({
        stream: scope.createStream(async function* () {
          try {
            await gate;
            pulled.push(1);
            yield ok(1);
            pulled.push(2);
            yield ok(2);
            pulled.push(3);
            yield ok(3);
          } finally {
            drained = true;
          }
        }),
      }),
    });

    const entry = asEntry(space.compose({ entry: {}, exit: { stream: required }, ending: source }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, strict: true });
    const call = host.run(entry, {}, { services: {} });
    const { stream } = await call;
    const cursor = host.read(stream);

    // Queue read BEFORE discard, then discard, then attempt a subsequent read.
    const queuedRead = cursor.next();
    cursor.discard();
    // Idempotent second cursor.discard() is a no-op; strict scope.discard(stream) panics once custody ends.
    cursor.discard();
    expect(() => host.discard(stream)).toThrow(/active custody/);

    const postDiscardRead = cursor.next();
    await expect(postDiscardRead).rejects.toThrow(/custody/);

    releaseFirst();
    expect(await queuedRead).toEqual({ done: false, value: ok(1) });

    host.abort(call).discard();
    host.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(pulled).toEqual([1, 2, 3]);
    expect(drained).toBe(true);

    // (a) Queued read that panics after cursor.discard() delivers to queued read and is NOT double-reported to waitUntil.
    const queuedPanic = new Error('queued-read-panic');
    let releasePanic!: () => void;
    const panicGate = new Promise<void>(resolve => { releasePanic = resolve; });
    const panicEntry = asEntry(space.compose({
      entry: {},
      exit: { stream: required },
      ending: space.defineStage({
        name: 'panic-source',
        return: { stream: required },
        execute: async (_facts, scope) => ({
          stream: scope.createStream(async function* () {
            await panicGate;
            throw queuedPanic;
          }),
        }),
      }),
    }));

    const bgPanic: Promise<unknown>[] = [];
    const bgErrorsPanic: unknown[] = [];
    const hostPanic = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPanic.push(p); },
      strict: true,
      onBackgroundError: error => { bgErrorsPanic.push(error); },
    });
    const callPanic = hostPanic.run(panicEntry, {}, { services: {} });
    const { stream: panicStream } = await callPanic;
    const panicCursor = hostPanic.read(panicStream);
    const p1 = panicCursor.next();
    panicCursor.discard();
    releasePanic();
    await expect(p1).rejects.toBe(queuedPanic);
    hostPanic.abort(callPanic).discard();
    hostPanic.close();
    const settledPanic = await Promise.allSettled(bgPanic);
    expect(settledPanic.every(r => r.status === 'fulfilled')).toBe(true);
    expect(bgErrorsPanic).toHaveLength(0);

    // (b) Two queued cursor.next() reads where the first panics: the second rejects (NOT `{ done: true }`).
    let releaseTwo!: () => void;
    const twoGate = new Promise<void>(resolve => { releaseTwo = resolve; });
    const twoBoom = new Error('first-queued-boom');
    const twoEntry = asEntry(space.compose({
      entry: {},
      exit: { stream: required },
      ending: space.defineStage({
        name: 'two-queued-source',
        return: { stream: required },
        execute: async (_facts, scope) => ({
          stream: scope.createStream(async function* () {
            await twoGate;
            throw twoBoom;
          }),
        }),
      }),
    }));

    const hostTwo = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, strict: true });
    const callTwo = hostTwo.run(twoEntry, {}, { services: {} });
    const { stream: twoStream } = await callTwo;
    const twoCursor = hostTwo.read(twoStream);
    const firstRead = twoCursor.next();
    const secondRead = twoCursor.next();
    releaseTwo();
    await expect(firstRead).rejects.toBe(twoBoom);
    const secondErr = await secondRead.then(() => null, (e: unknown) => e as Error);
    expect(secondErr).toBeInstanceOf(Error);
    expect(secondErr?.message).toMatch(/Stream has already panicked/);
    expect(secondErr?.cause).toBe(twoBoom);
    hostTwo.abort(callTwo).discard();
    hostTwo.close();
  });

  it('panics on yielding after Err, enforces for-await early break cleanup vs holder-exit leak panic, and rejects transferring opened streams', async () => {
    const space = defineFacts<{ mode: 'yield-after-err' | 'early-break-leak' | 'transfer-opened' }, { ok: boolean; stream?: ManagedStream<number, string> }>();

    const yieldAfterErrStage = space.defineStage({
      name: 'yield-after-err',
      request: { needs: { mode: required } },
      return: { ok: required },
      execute: async (facts, scope) => {
        if (facts.mode === 'yield-after-err') {
          const s = scope.createStream(async function* () {
            yield err('first-err');
            yield ok(2);
          });
          const cursor = scope.read(s);
          expect(await cursor.next()).toEqual({ done: false, value: err('first-err') });
          await cursor.next();
          return { ok: true };
        }

        if (facts.mode === 'early-break-leak') {
          const s = scope.createStream(async function* () {
            yield ok(1);
            yield ok(2);
          });
          let finallyRan = false;
          const cursor = scope.read(s);
          try {
            for await (const item of cursor) {
              expect(item).toEqual(ok(1));
              break; // iterator.return() must not throw here!
            }
          } finally {
            finallyRan = true;
          }
          expect(finallyRan).toBe(true);
          // Forgot cursor.discard() -> unfulfilled custody must panic at holder exit!
          return { ok: true };
        }

        // Attempt to transfer an already-opened stream into wrapStream -> panics.
        const s = scope.createStream(async function* () { yield ok(1); });
        const cursor = scope.read(s);
        try {
          scope.wrapStream(s, async function* (inner) {
            for await (const item of inner) yield item;
          });
        } finally {
          cursor.discard();
        }
        return { ok: true };
      },
    });

    const entry = asEntry(space.compose({
      entry: { mode: required },
      exit: { ok: required },
      ending: yieldAfterErrStage,
    }));

    const cases: Array<['yield-after-err' | 'early-break-leak' | 'transfer-opened', RegExp]> = [
      ['yield-after-err', /after terminal Err/],
      ['early-break-leak', /unfulfilled stream custody/],
      ['transfer-opened', /unopened custody/],
    ];

    for (const [mode, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, strict: true });
      const call = host.run(entry, { mode }, { services: {} });
      await expect(call).rejects.toThrow(pattern);
      host.abort(call).discard();
      host.close();
      await Promise.allSettled(bg);
    }
  });
});
