import { describe, expect, it } from 'vitest';

import {
  compile,
  createStream,
  defineSpace,
  err,
  isResource,
  isStream,
  ok,
  required,
  transformStream,
} from '../src/index.ts';
import type { BackgroundErrorSource, Stream } from '../src/index.ts';
import { createHostScope } from '@floway-dev/pipeline-core';

describe('Floway Stream and StreamReader semantics', () => {
  it('collects incrementally, discards remaining source early to return a scalar while drain runs, and converts live stream panic to stage panic', async () => {
    const space = defineSpace<
      { mode: 'early-discard' | 'live-panic' },
      { stream: Stream<string, string>; text: string }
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
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { stream, ...rest } = res;
        expect(isStream(stream)).toBe(true);
        expect(isResource(stream)).toBe(true);
        expect(isStream({})).toBe(false);
        const reader = scope.open(stream);
        const collected: string[] = [];
        try {
          for await (const item of reader) {
            if (!item.ok) break;
            collected.push(item.value);
            if (collected.length === 2) {
              reader.discard();
              break;
            }
          }
        } finally {
          reader.discard();
        }
        return { ...rest, text: collected.join('') };
      },
    });

    const producer = space.defineStage({
      name: 'source',
      needs: { mode: required },
      returns: { stream: required },
      execute: async (req, scope) => ({
        stream: createStream(scope, async function* () {
          try {
            yield ok('A');
            if (req.mode === 'live-panic') throw livePanic;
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

    const compiled = compile(space.compose('collector-pipeline', {
      entry: { mode: required },
      exit: { text: required },
      stages: [collector],
      tail: producer,
    }));

    // 1. Early discard returns scalar while background drain pulls the remaining frames and runs finally.
    const bg: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call1 = host1.run(compiled, { mode: 'early-discard' }, { services: {} });
    expect(await call1).toEqual({ text: 'AB' });
    host1.cancel(call1);
    host1.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(sourceDrained).toBe(true);
    expect(sourceYieldedAfterLimit).toBe(2);

    // 2. Live stream panic converts directly into a stage panic.
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call2 = host2.run(compiled, { mode: 'live-panic' }, { services: {} });
    await expect(call2).rejects.toBe(livePanic);
    host2.cancel(call2);
    host2.close();
  });

  it('folds multi-round ReAct calls inside a stream producer using polymorphic next, enforces producer child call discard, and propagates round-2 panics as stream panics', async () => {
    const space = defineSpace<
      { round: number; mode: 'ok' | 'round2-panic' | 'forget-discard' },
      { stream: Stream<string, never> }
    >();

    const round2Panic = new Error('round2-upstream-panic');

    const hostedTools = space.defineStage({
      name: 'hosted-tools',
      needs: { round: required, mode: required },
      through: {
        request: { provides: { round: required } },
        response: { needs: { stream: required }, provides: { stream: required } },
      },
      execute: async (req, scope) => {
        const round1 = await scope.next(req);
        const folded = transformStream(scope, round1.stream, async function* (reader, producer) {
          let needRound2 = false;
          for await (const item of reader) {
            if (!item.ok) { yield item; return; }
            if (item.value === 'TOOL_CALL') {
              needRound2 = true;
              continue;
            }
            yield item;
          }

          if (needRound2) {
            const call2 = producer.next({ ...req, round: 2 });
            try {
              const res2 = await call2;
              for await (const item2 of producer.open(res2.stream)) {
                yield item2;
              }
            } finally {
              if (req.mode !== 'forget-discard') {
                producer.cancel(call2);
              }
            }
          }
        });
        return { ...round1, stream: folded };
      },
    });

    const upstream = space.defineStage({
      name: 'upstream',
      needs: { round: required, mode: required },
      returns: { stream: required },
      execute: async (req, scope) => {
        if (req.round === 2 && req.mode === 'round2-panic') {
          throw round2Panic;
        }
        return {
          stream: createStream(scope, async function* () {
            if (req.round === 1) {
              yield ok('r1-part');
              yield ok('TOOL_CALL');
            } else {
              yield ok('r2-final');
            }
          }),
        };
      },
    });

    const compiled = compile(space.compose('hosted-tools-react', {
      entry: { round: required, mode: required },
      exit: { stream: required },
      stages: [hostedTools],
      tail: upstream,
    }));

    // 1. Clean 2-round fold.
    const hostOk = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callOk = hostOk.run(compiled, { round: 1, mode: 'ok' }, { services: {} });
    const resOk = await callOk;
    const chunks: string[] = [];
    for await (const item of hostOk.open(resOk.stream)) {
      if (item.ok) chunks.push(item.value);
    }
    hostOk.cancel(callOk);
    hostOk.close();
    expect(chunks).toEqual(['r1-part', 'r2-final']);

    // 2. Round-2 child panic propagates as a stream panic.
    const hostPanic = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callPanic = hostPanic.run(compiled, { round: 1, mode: 'round2-panic' }, { services: {} });
    const resPanic = await callPanic;
    const readerPanic = hostPanic.open(resPanic.stream);
    expect(await readerPanic.next()).toEqual({ done: false, value: ok('r1-part') });
    await expect(readerPanic.next()).rejects.toBe(round2Panic);
    hostPanic.cancel(callPanic);
    hostPanic.close();

    // 3. Forgetting to discard producer child call triggers leak panic at stream completion.
    const bgLeak: Promise<unknown>[] = [];
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgLeak.push(p); }, assertions: true });
    const callLeak = hostLeak.run(compiled, { round: 1, mode: 'forget-discard' }, { services: {} });
    const resLeak = await callLeak;
    const readerLeak = hostLeak.open(resLeak.stream);
    expect(await readerLeak.next()).toEqual({ done: false, value: ok('r1-part') });
    expect(await readerLeak.next()).toEqual({ done: false, value: ok('r2-final') });
    await expect(readerLeak.next()).rejects.toThrow(/undiscarded child call/);
    hostLeak.cancel(callLeak);
    hostLeak.close();
    await Promise.allSettled(bgLeak);

    // 4. Polymorphic `producer.into` inside a stream producer.
    const intoSpace = defineSpace<{ seed: string }, { stream: Stream<string, never> }>();
    const targetPipe = intoSpace.compose('into-target', {
      entry: { seed: required },
      exit: { stream: required },
      tail: intoSpace.defineStage({
        name: 'into-target',
        needs: { seed: required },
        returns: { stream: required },
        execute: async (req, scope) => ({
          stream: createStream(scope, async function* () {
            yield ok(`target:${req.seed}`);
          }),
        }),
      }),
    });
    const intoProducerCompiled = compile(intoSpace.compose('into-producer', {
      entry: { seed: required },
      exit: { stream: required },
      tail: intoSpace.defineStage({
        name: 'into-producer-stage',
        needs: { seed: required },
        returns: { stream: required },
        into: {
          branch: {
            request: { provides: { seed: required } },
            response: { needs: { stream: required } },
          },
        },
        execute: async (req, scope) => ({
          stream: createStream(scope, async function* (producer) {
            yield ok(`head:${req.seed}`);
            const subCall = producer.into.branch({ seed: `${req.seed}+1` });
            try {
              const subRes = await subCall;
              for await (const item of producer.open(subRes.stream)) {
                yield item;
              }
            } finally {
              producer.cancel(subCall);
            }
          }),
        }),
      }),
      targets: { branch: targetPipe },
    }));

    const hostInto = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callInto = hostInto.run(intoProducerCompiled, { seed: 'A' }, { services: {} });
    const resInto = await callInto;
    const intoChunks: string[] = [];
    for await (const item of hostInto.open(resInto.stream)) {
      if (item.ok) intoChunks.push(item.value);
    }
    hostInto.cancel(callInto);
    hostInto.close();
    expect(intoChunks).toEqual(['head:A', 'target:A+1']);
  });

  it('drains guard tail after yield Err -> reader.discard() when encoder returns normally on terminal Err', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<string, string> }>();
    const trace: string[] = [];

    const encoder = space.defineStage({
      name: 'encoder',
      through: {
        response: { needs: { stream: required }, provides: { stream: required } },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const encoded = transformStream(scope, res.stream, async function* (reader) {
          for await (const item of reader) {
            if (!item.ok) {
              yield ok(`ERR_BYTES:${item.error}`);
              // Return normally without calling reader.discard(); holder exit drains guard tail.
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
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const guarded = transformStream(scope, res.stream, async function* (reader) {
          try {
            for await (const item of reader) {
              if (!item.ok) { yield item; return; }
              if (item.value === 'BAD') {
                yield err('bad-frame');
                trace.push('guard-resumed-after-yield-err');
                reader.discard();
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
      returns: { stream: required },
      execute: async (_req, scope) => ({
        stream: createStream(scope, async function* () {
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

    const compiled = compile(space.compose('guard-drain', {
      entry: {},
      exit: { stream: required },
      stages: [encoder, guard],
      tail: source,
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call = host.run(compiled, {}, { services: {} });
    const res = await call;

    const output: string[] = [];
    const reader = host.open(res.stream);
    for await (const item of reader) {
      expect(item.ok).toBe(true);
      if (item.ok) output.push(item.value);
    }
    host.cancel(call);
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(output).toEqual(['DATA:good', 'ERR_BYTES:bad-frame']);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(trace).toEqual(['guard-resumed-after-yield-err', 'guard-finally', 'source-finally']);
  });

  it('delivers background drain panic to waitUntil and onBackgroundError with original error while client delivery succeeds', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<number, never>; scalar: number }>();
    const cause = new Error('tcp-reset');
    const drainBoom = new Error('background-drain-panic', { cause });

    const discarder = space.defineStage({
      name: 'discarder',
      through: {
        response: { needs: { stream: required }, consumes: ['stream'], provides: { scalar: required } },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { stream, ...rest } = res;
        const reader = scope.open(stream);
        const first = await reader.next();
        reader.discard();
        return { ...rest, scalar: !first.done && first.value.ok ? first.value.value : -1 };
      },
    });

    const source = space.defineStage({
      name: 'source',
      returns: { stream: required },
      execute: async (_req, scope) => ({
        stream: createStream(scope, async function* () {
          yield ok(10);
          throw drainBoom;
        }),
      }),
    });

    const compiled = compile(space.compose('drain-panic', {
      entry: {},
      exit: { scalar: required },
      stages: [discarder],
      tail: source,
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });

    const call = host.run(compiled, {}, { services: {} });
    expect(await call).toEqual({ scalar: 10 });
    host.cancel(call);
    host.close();

    const settled = await Promise.allSettled(bg);
    expect(settled).toEqual([{ status: 'rejected', reason: drainBoom }]);
    expect(bgErrors.some(e => e.error === drainBoom && (e.error as Error).cause === cause && e.source === 'resource-dispose')).toBe(true);
  });

  it('delivers queued reader.next() reads normally after discard, drains afterward, and fails subsequent reads on custody', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<number, never> }>();
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const pulled: number[] = [];
    let drained = false;

    const source = space.defineStage({
      name: 'queued-source',
      returns: { stream: required },
      execute: async (_req, scope) => ({
        stream: createStream(scope, async function* () {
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

    const compiled = compile(space.compose('queued-reads', { entry: {}, exit: { stream: required }, tail: source }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call = host.run(compiled, {}, { services: {} });
    const { stream } = await call;
    const reader = host.open(stream);

    // Queue read BEFORE discard, then discard, then attempt a subsequent read.
    const queuedRead = reader.next();
    reader.discard();
    // Idempotent second reader.discard() is a no-op; strict scope.discard(stream) panics once custody ends.
    reader.discard();
    expect(() => host.discard(stream)).toThrow(/active custody/);

    const postDiscardRead = reader.next();
    await expect(postDiscardRead).rejects.toThrow(/custody/);

    releaseFirst();
    expect(await queuedRead).toEqual({ done: false, value: ok(1) });

    host.cancel(call);
    host.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(pulled).toEqual([1, 2, 3]);
    expect(drained).toBe(true);

    // (a) Queued read that panics after reader.discard() delivers to queued read and is NOT double-reported to waitUntil.
    const queuedPanic = new Error('queued-read-panic');
    let releasePanic!: () => void;
    const panicGate = new Promise<void>(resolve => { releasePanic = resolve; });
    const panicCompiled = compile(space.compose('queued-panic', {
      entry: {},
      exit: { stream: required },
      tail: space.defineStage({
        name: 'panic-source',
        returns: { stream: required },
        execute: async (_req, scope) => ({
          stream: createStream(scope, async function* () {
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
      assertions: true,
      onBackgroundError: error => { bgErrorsPanic.push(error); },
    });
    const callPanic = hostPanic.run(panicCompiled, {}, { services: {} });
    const { stream: panicStream } = await callPanic;
    const panicReader = hostPanic.open(panicStream);
    const p1 = panicReader.next();
    panicReader.discard();
    releasePanic();
    await expect(p1).rejects.toBe(queuedPanic);
    hostPanic.cancel(callPanic);
    hostPanic.close();
    const settledPanic = await Promise.allSettled(bgPanic);
    expect(settledPanic.every(r => r.status === 'fulfilled')).toBe(true);
    expect(bgErrorsPanic).toHaveLength(0);

    // (b) Two queued reader.next() reads where the first panics: the second rejects (NOT `{ done: true }`).
    let releaseTwo!: () => void;
    const twoGate = new Promise<void>(resolve => { releaseTwo = resolve; });
    const twoBoom = new Error('first-queued-boom');
    const twoCompiled = compile(space.compose('two-queued', {
      entry: {},
      exit: { stream: required },
      tail: space.defineStage({
        name: 'two-queued-source',
        returns: { stream: required },
        execute: async (_req, scope) => ({
          stream: createStream(scope, async function* () {
            await twoGate;
            throw twoBoom;
          }),
        }),
      }),
    }));

    const hostTwo = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callTwo = hostTwo.run(twoCompiled, {}, { services: {} });
    const { stream: twoStream } = await callTwo;
    const twoReader = hostTwo.open(twoStream);
    const firstRead = twoReader.next();
    const secondRead = twoReader.next();
    releaseTwo();
    await expect(firstRead).rejects.toBe(twoBoom);
    const secondErr = await secondRead.then(() => null, (e: unknown) => e as Error);
    expect(secondErr).toBeInstanceOf(Error);
    expect(secondErr?.message).toMatch(/Stream has already panicked/);
    expect(secondErr?.cause).toBe(twoBoom);
    hostTwo.cancel(callTwo);
    hostTwo.close();
  });

  it('panics on yielding after Err, enforces for-await early break cleanup vs holder-exit leak panic, and rejects transforming opened streams', async () => {
    const space = defineSpace<{ mode: 'yield-after-err' | 'early-break-leak' | 'transfer-opened' }, { ok: boolean; stream?: Stream<number, string> }>();

    const yieldAfterErrStage = space.defineStage({
      name: 'yield-after-err',
      needs: { mode: required },
      returns: { ok: required },
      execute: async (req, scope) => {
        if (req.mode === 'yield-after-err') {
          const s = createStream(scope, async function* () {
            yield err('first-err');
            yield ok(2);
          });
          const reader = scope.open(s);
          expect(await reader.next()).toEqual({ done: false, value: err('first-err') });
          await reader.next();
          return { ok: true };
        }

        if (req.mode === 'early-break-leak') {
          const s = createStream(scope, async function* () {
            yield ok(1);
            yield ok(2);
          });
          let finallyRan = false;
          const reader = scope.open(s);
          try {
            for await (const item of reader) {
              expect(item).toEqual(ok(1));
              break; // iterator.return() must not throw here!
            }
          } finally {
            finallyRan = true;
          }
          expect(finallyRan).toBe(true);
          // Forgot reader.discard() -> unfulfilled custody must panic at holder exit!
          return { ok: true };
        }

        // Attempt to transfer an already-opened stream into transformStream -> panics.
        const s = createStream(scope, async function* () { yield ok(1); });
        const reader = scope.open(s);
        try {
          transformStream(scope, s, async function* (inner) {
            for await (const item of inner) yield item;
          });
        } finally {
          reader.discard();
        }
        return { ok: true };
      },
    });

    const compiled = compile(space.compose('stream-invariants', {
      entry: { mode: required },
      exit: { ok: required },
      tail: yieldAfterErrStage,
    }));

    const cases: Array<['yield-after-err' | 'early-break-leak' | 'transfer-opened', RegExp]> = [
      ['yield-after-err', /after terminal Err/],
      ['early-break-leak', /unfulfilled resource custody/],
      ['transfer-opened', /unopened custody/],
    ];

    for (const [mode, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
      const call = host.run(compiled, { mode }, { services: {} });
      await expect(call).rejects.toThrow(pattern);
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
    }
  });
});
