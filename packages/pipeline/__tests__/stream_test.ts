import { describe, expect, it } from 'vitest';

import {
  compile,
  createStream,
  defineSpace,
  err,
  isStream,
  ok,
  required,
  transformStream,
} from '../src/index.ts';
import type { BackgroundErrorSource, Stream, StreamScope } from '../src/index.ts';
import { createHostScope, isResource } from '@floway-dev/pipeline-core';

describe('Floway Stream and StreamReader semantics', () => {
  it('collects incrementally, cancels remaining source on early discard without draining further frames, and converts live stream panic to stage panic', async () => {
    const space = defineSpace<
      { mode: 'early-discard' | 'live-panic' },
      { stream: Stream<string, string>; text: string }
    >();

    const livePanic = new Error('live-stream-boom');
    let sourceFinallyRan = false;
    let sourceYieldedAfterLimit = 0;

    const collector = space.stage.step({
      name: 'collector',
      response: {
        needs: { stream: required },
        consumes: ['stream'],
        provides: { text: required },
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

    const producer = space.stage.terminal({
      name: 'source',
      request: { mode: required },
      response: { stream: required },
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
            sourceFinallyRan = true;
          }
        }),
      }),
    });

    const compiled = compile(space.compose('collector-pipeline', {
      request: { mode: required },
      response: { text: required },
      stages: [collector, producer],
    }));

    // 1. Early discard returns scalar while background cancel runs finally without pulling remaining frames.
    const bg: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call1 = host1.run(compiled, { mode: 'early-discard' }, {});
    expect(await call1).toEqual({ text: 'AB' });
    host1.cancel(call1);
    host1.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(sourceFinallyRan).toBe(true);
    expect(sourceYieldedAfterLimit).toBe(0);

    // 2. Live stream panic converts directly into a stage panic.
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const call2 = host2.run(compiled, { mode: 'live-panic' }, {});
    await expect(call2).rejects.toBe(livePanic);
    host2.cancel(call2);
    host2.close();
  });

  it('folds multi-round ReAct calls inside a stream producer using polymorphic next, enforces producer child call cancel, and propagates round-2 panics as stream panics', async () => {
    const space = defineSpace<
      { round: number; mode: 'ok' | 'round2-panic' | 'forget-cancel' },
      { stream: Stream<string, never> }
    >();

    const round2Panic = new Error('round2-upstream-panic');

    const hostedTools = space.stage.step({
      name: 'hosted-tools',
      request: {
        needs: { round: required, mode: required },
        provides: { round: required },
      },
      response: { needs: { stream: required }, provides: { stream: required } },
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
              if (req.mode !== 'forget-cancel') {
                producer.cancel(call2);
              }
            }
          }
        });
        return { ...round1, stream: folded };
      },
    });

    const upstream = space.stage.terminal({
      name: 'upstream',
      request: { round: required, mode: required },
      response: { stream: required },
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
      request: { round: required, mode: required },
      response: { stream: required },
      stages: [hostedTools, upstream],
    }));

    // 1. Clean 2-round fold.
    const hostOk = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callOk = hostOk.run(compiled, { round: 1, mode: 'ok' }, {});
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
    const callPanic = hostPanic.run(compiled, { round: 1, mode: 'round2-panic' }, {});
    const resPanic = await callPanic;
    const readerPanic = hostPanic.open(resPanic.stream);
    expect(await readerPanic.next()).toEqual({ done: false, value: ok('r1-part') });
    await expect(readerPanic.next()).rejects.toBe(round2Panic);
    hostPanic.cancel(callPanic);
    hostPanic.close();

    // 3. Forgetting to cancel producer child call triggers leak panic at stream completion.
    const bgLeak: Promise<unknown>[] = [];
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgLeak.push(p); }, assertions: true });
    const callLeak = hostLeak.run(compiled, { round: 1, mode: 'forget-cancel' }, {});
    const resLeak = await callLeak;
    const readerLeak = hostLeak.open(resLeak.stream);
    expect(await readerLeak.next()).toEqual({ done: false, value: ok('r1-part') });
    expect(await readerLeak.next()).toEqual({ done: false, value: ok('r2-final') });
    await expect(readerLeak.next()).rejects.toThrow(/uncancelled child call/);
    hostLeak.cancel(callLeak);
    hostLeak.close();
    await Promise.allSettled(bgLeak);

    // 4. Polymorphic `producer.to` inside a stream producer.
    const branchSpace = defineSpace<{ seed: string }, { stream: Stream<string, never> }>();
    const targetPipe = branchSpace.compose('branch-target', {
      request: { seed: required },
      response: { stream: required },
      stages: [branchSpace.stage.terminal({
        name: 'branch-target',
        request: { seed: required },
        response: { stream: required },
        execute: async (req, scope) => ({
          stream: createStream(scope, async function* () {
            yield ok(`target:${req.seed}`);
          }),
        }),
      })],
    });
    const branchProducer = branchSpace.stage.branch({
      name: 'branch-producer-stage',
      request: { seed: required },
      shortCircuit: { stream: required },
      to: {
        target: {
          request: { provides: { seed: required } },
          response: { needs: { stream: required } },
        },
      },
      execute: async (req, scope) => ({
        stream: createStream(scope, async function* (producer) {
          yield ok(`head:${req.seed}`);
          const subCall = producer.to.target({ ...req, seed: `${req.seed}+1` });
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
    });
    const branchProducerCompiled = compile(branchSpace.compose('branch-producer', {
      request: { seed: required },
      response: { stream: required },
      stages: [branchProducer.to({ target: targetPipe })],
    }));

    const hostBranch = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callBranch = hostBranch.run(branchProducerCompiled, { seed: 'A' }, {});
    const resBranch = await callBranch;
    const branchChunks: string[] = [];
    for await (const item of hostBranch.open(resBranch.stream)) {
      if (item.ok) branchChunks.push(item.value);
    }
    hostBranch.cancel(callBranch);
    hostBranch.close();
    expect(branchChunks).toEqual(['head:A', 'target:A+1']);
  });

  it('cancels settled guard and source via iterator.return() without resuming past yield Err when encoder returns normally', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<string, string> }>();
    const trace: string[] = [];

    const encoder = space.stage.step({
      name: 'encoder',
      response: { needs: { stream: required }, provides: { stream: required } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const encoded = transformStream(scope, res.stream, async function* (reader) {
          for await (const item of reader) {
            if (!item.ok) {
              yield ok(`ERR_BYTES:${item.error}`);
              // Return normally without calling reader.discard(); holder exit cancels settled guard.
              return;
            }
            yield ok(`DATA:${item.value}`);
          }
        });
        return { ...res, stream: encoded };
      },
    });

    const guard = space.stage.step({
      name: 'guard',
      response: { needs: { stream: required }, provides: { stream: required } },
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

    const source = space.stage.terminal({
      name: 'source',
      response: { stream: required },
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

    const compiled = compile(space.compose('guard-cancel', {
      request: {},
      response: { stream: required },
      stages: [encoder, guard, source],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call = host.run(compiled, {}, {});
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
    expect(trace).toEqual(['guard-finally', 'source-finally']);
  });

  it('delivers background dispose panic to waitUntil and onBackgroundError with original error while client delivery succeeds', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<number, never>; scalar: number }>();
    const cause = new Error('tcp-reset');
    const disposeBoom = new Error('background-dispose-panic', { cause });

    const discarder = space.stage.step({
      name: 'discarder',
      response: { needs: { stream: required }, consumes: ['stream'], provides: { scalar: required } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { stream, ...rest } = res;
        const reader = scope.open(stream);
        const first = await reader.next();
        reader.discard();
        return { ...rest, scalar: !first.done && first.value.ok ? first.value.value : -1 };
      },
    });

    const source = space.stage.terminal({
      name: 'source',
      response: { stream: required },
      execute: async (_req, scope) => ({
        stream: createStream(scope, async function* () {
          try {
            yield ok(10);
            yield ok(20);
          } finally {
            throw disposeBoom;
          }
        }),
      }),
    });

    const compiled = compile(space.compose('dispose-panic', {
      request: {},
      response: { scalar: required },
      stages: [discarder, source],
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });

    const call = host.run(compiled, {}, {});
    expect(await call).toEqual({ scalar: 10 });
    host.cancel(call);
    host.close();

    const settled = await Promise.allSettled(bg);
    expect(settled).toEqual([{ status: 'rejected', reason: disposeBoom }]);
    expect(bgErrors.some(e => e.error === disposeBoom && (e.error as Error).cause === cause && e.source === 'resource-dispose')).toBe(true);
  });

  it('delivers queued reader.next() reads normally after discard, cancels afterward without draining remaining items, and fails subsequent reads on custody', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<number, never> }>();
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const pulled: number[] = [];
    let finallyRan = false;

    const source = space.stage.terminal({
      name: 'queued-source',
      response: { stream: required },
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
            finallyRan = true;
          }
        }),
      }),
    });

    const compiled = compile(space.compose('queued-reads', { request: {}, response: { stream: required }, stages: [source] }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
    const call = host.run(compiled, {}, {});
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
    expect(pulled).toEqual([1]);
    expect(finallyRan).toBe(true);

    // (a) Queued read that panics after reader.discard() delivers to queued read and is NOT double-reported to waitUntil.
    const queuedPanic = new Error('queued-read-panic');
    let releasePanic!: () => void;
    const panicGate = new Promise<void>(resolve => { releasePanic = resolve; });
    const panicCompiled = compile(space.compose('queued-panic', {
      request: {},
      response: { stream: required },
      stages: [space.stage.terminal({
        name: 'panic-source',
        response: { stream: required },
        execute: async (_req, scope) => ({
          stream: createStream(scope, async function* () {
            await panicGate;
            throw queuedPanic;
          }),
        }),
      })],
    }));

    const bgPanic: Promise<unknown>[] = [];
    const bgErrorsPanic: unknown[] = [];
    const hostPanic = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bgPanic.push(p); },
      assertions: true,
      onBackgroundError: error => { bgErrorsPanic.push(error); },
    });
    const callPanic = hostPanic.run(panicCompiled, {}, {});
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
      request: {},
      response: { stream: required },
      stages: [space.stage.terminal({
        name: 'two-queued-source',
        response: { stream: required },
        execute: async (_req, scope) => ({
          stream: createStream(scope, async function* () {
            await twoGate;
            throw twoBoom;
          }),
        }),
      })],
    }));

    const hostTwo = createHostScope({ signal: new AbortController().signal, waitUntil: () => {}, assertions: true });
    const callTwo = hostTwo.run(twoCompiled, {}, {});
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

    const yieldAfterErrStage = space.stage.terminal({
      name: 'yield-after-err',
      request: { mode: required },
      response: { ok: required },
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
      request: { mode: required },
      response: { ok: required },
      stages: [yieldAfterErrStage],
    }));

    const cases: Array<['yield-after-err' | 'early-break-leak' | 'transfer-opened', RegExp]> = [
      ['yield-after-err', /after terminal Err/],
      ['early-break-leak', /unfulfilled resource custody/],
      ['transfer-opened', /unopened custody/],
    ];

    for (const [mode, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); }, assertions: true });
      const call = host.run(compiled, { mode }, {});
      await expect(call).rejects.toThrow(pattern);
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
    }
  });

  it('disposes unopened streams and transform chains synchronously in O(1) via disposeSignal without running generator bodies', async () => {
    const space = defineSpace<
      { mode: 'never-opened' | 'opened-unpulled' | 'transform-chain' },
      { stream: Stream<string, never> }
    >();

    let leafDisposeCalls = 0;
    let leafBodyStarted = false;
    let middleDisposeCalls = 0;
    let middleBodyStarted = false;
    let outerDisposeCalls = 0;
    let outerBodyStarted = false;
    let observedRequestSignalAborted: boolean | null = null;

    const reset = (): void => {
      leafDisposeCalls = 0;
      leafBodyStarted = false;
      middleDisposeCalls = 0;
      middleBodyStarted = false;
      outerDisposeCalls = 0;
      outerBodyStarted = false;
      observedRequestSignalAborted = null;
    };

    const leaf = space.stage.terminal({
      name: 'leaf',
      request: { mode: required },
      response: { stream: required },
      execute: async (req, scope) => {
        const base = createStream(scope, (producer: StreamScope) => {
          producer.disposeSignal.addEventListener('abort', () => {
            leafDisposeCalls += 1;
            observedRequestSignalAborted = producer.signal.aborted;
          }, { once: true });
          return (async function* () {
            leafBodyStarted = true;
            yield ok('never-read');
          })();
        });

        if (req.mode !== 'transform-chain') {
          return { stream: base };
        }

        const middle = transformStream(scope, base, (reader, producer) => {
          producer.disposeSignal.addEventListener('abort', () => {
            middleDisposeCalls += 1;
          }, { once: true });
          return (async function* () {
            middleBodyStarted = true;
            for await (const item of reader) yield item;
          })();
        });

        const outer = transformStream(scope, middle, (reader, producer) => {
          producer.disposeSignal.addEventListener('abort', () => {
            outerDisposeCalls += 1;
          }, { once: true });
          return (async function* () {
            outerBodyStarted = true;
            for await (const item of reader) yield item;
          })();
        });

        return { stream: outer };
      },
    });

    const compiled = compile(space.compose('unopened-o1-dispose', {
      request: { mode: required },
      response: { stream: required },
      stages: [leaf],
    }));

    // 1. Discarded before open().
    reset();
    const bg1: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg1.push(p); }, assertions: true });
    const call1 = host1.run(compiled, { mode: 'never-opened' }, {});
    const { stream: s1 } = await call1;
    host1.discard(s1);
    expect(leafDisposeCalls).toBe(1);
    expect(leafBodyStarted).toBe(false);
    expect(observedRequestSignalAborted).toBe(false);
    expect(bg1).toHaveLength(0);
    host1.cancel(call1);
    host1.close();

    // 2. Opened, then discarded before any reader.next().
    reset();
    const bg2: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg2.push(p); }, assertions: true });
    const call2 = host2.run(compiled, { mode: 'opened-unpulled' }, {});
    const { stream: s2 } = await call2;
    const reader2 = host2.open(s2);
    reader2.discard();
    expect(leafDisposeCalls).toBe(1);
    expect(leafBodyStarted).toBe(false);
    expect(observedRequestSignalAborted).toBe(false);
    expect(bg2).toHaveLength(0);
    host2.cancel(call2);
    host2.close();

    // 3. 2-layer unopened transformStream chain cascades synchronously down to leaf in O(1).
    reset();
    const bg3: Promise<unknown>[] = [];
    const host3 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg3.push(p); }, assertions: true });
    const call3 = host3.run(compiled, { mode: 'transform-chain' }, {});
    const { stream: s3 } = await call3;
    host3.discard(s3);
    expect(outerDisposeCalls).toBe(1);
    expect(middleDisposeCalls).toBe(1);
    expect(leafDisposeCalls).toBe(1);
    expect(outerBodyStarted).toBe(false);
    expect(middleBodyStarted).toBe(false);
    expect(leafBodyStarted).toBe(false);
    expect(observedRequestSignalAborted).toBe(false);
    expect(bg3).toHaveLength(0);
    host3.cancel(call3);
    host3.close();
  });

  it('discards nested 2-layer transformStream mid-pull without deadlocking, skips post-loop EOF code, and runs finally blocks cleanly', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<string, never> }>();

    let leafReadStarted!: () => void;
    const leafWaiting = new Promise<void>(resolve => { leafReadStarted = resolve; });
    let leafCancelledSync = false;
    let leafFinallyRan = false;
    let innerReachedEof = false;
    let innerFinallyRan = false;
    let innerDetachedRan = false;
    let outerReachedEof = false;
    let outerFinallyRan = false;
    let outerDetachedRan = false;

    const leafStage = space.stage.terminal({
      name: 'leaf-io',
      response: { stream: required },
      execute: async (_req, scope) => ({
        stream: createStream(scope, producer => {
          let unblockRead: (() => void) | null = null;
          producer.disposeSignal.addEventListener('abort', () => {
            leafCancelledSync = true;
            unblockRead?.();
          }, { once: true });

          return (async function* () {
            try {
              yield ok('first');
              await new Promise<void>(resolve => {
                if (producer.disposeSignal.aborted) {
                  resolve();
                  return;
                }
                unblockRead = resolve;
                leafReadStarted();
              });
              if (producer.disposeSignal.aborted) return;
              yield ok('unreachable');
            } finally {
              leafFinallyRan = true;
            }
          })();
        }),
      }),
    });

    const innerTransform = space.stage.step({
      name: 'inner-transform',
      response: { needs: { stream: required }, provides: { stream: required } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return {
          ...res,
          stream: transformStream(scope, res.stream, async function* (reader, producer) {
            try {
              for await (const item of reader) {
                yield item;
              }
              innerReachedEof = true;
            } finally {
              innerFinallyRan = true;
              producer.detach(() => { innerDetachedRan = true; });
            }
          }),
        };
      },
    });

    const outerTransform = space.stage.step({
      name: 'outer-transform',
      response: { needs: { stream: required }, provides: { stream: required } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        return {
          ...res,
          stream: transformStream(scope, res.stream, async function* (reader, producer) {
            try {
              for await (const item of reader) {
                yield item;
              }
              outerReachedEof = true;
            } finally {
              outerFinallyRan = true;
              producer.detach(() => { outerDetachedRan = true; });
            }
          }),
        };
      },
    });

    const compiled = compile(space.compose('nested-mid-pull-discard', {
      request: {},
      response: { stream: required },
      stages: [outerTransform, innerTransform, leafStage],
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });

    const call = host.run(compiled, {}, {});
    const { stream } = await call;
    const reader = host.open(stream);

    expect(await reader.next()).toEqual({ done: false, value: ok('first') });

    // Start second pull so both transform layers are actively awaiting leaf I/O.
    const inFlight = reader.next();
    await leafWaiting;

    // Discard synchronously cancels upstream chain down to leaf disposeSignal without deadlock.
    reader.discard();
    expect(leafCancelledSync).toBe(true);

    expect(await inFlight).toEqual({ done: true, value: undefined });

    host.cancel(call);
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(bgErrors).toHaveLength(0);
    expect(leafFinallyRan).toBe(true);
    expect(innerFinallyRan).toBe(true);
    expect(outerFinallyRan).toBe(true);
    expect(innerDetachedRan).toBe(true);
    expect(outerDetachedRan).toBe(true);
    expect(innerReachedEof).toBe(false);
    expect(outerReachedEof).toBe(false);
  });

  it('exits filtering transformStream cleanly via STREAM_DISPOSED instead of custody error when source yields while discarded', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<string, never> }>();

    let releaseLeaf!: () => void;
    const leafGate = new Promise<void>(resolve => { releaseLeaf = resolve; });
    let reachedEof = false;
    let finallyRan = false;

    const compiled = compile(space.compose('filter-discard', {
      request: {},
      response: { stream: required },
      stages: [
        space.stage.step({
          name: 'filter',
          response: { needs: { stream: required }, provides: { stream: required } },
          execute: async (req, scope) => {
            const res = await scope.next(req);
            return {
              ...res,
              stream: transformStream(scope, res.stream, async function* (reader) {
                try {
                  for await (const item of reader) {
                    if (item.ok && item.value === 'skip-me') continue;
                    yield item;
                  }
                  reachedEof = true;
                } finally {
                  finallyRan = true;
                }
              }),
            };
          },
        }),
        space.stage.terminal({
          name: 'source',
          response: { stream: required },
          execute: async (_req, scope) => ({
            stream: createStream(scope, async function* () {
              await leafGate;
              yield ok('skip-me');
              yield ok('after-skip');
            }),
          }),
        }),
      ],
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      assertions: true,
      onBackgroundError: error => { bgErrors.push(error); },
    });

    const call = host.run(compiled, {}, {});
    const { stream } = await call;
    const reader = host.open(stream);

    const pending = reader.next();
    await Promise.resolve();
    reader.discard();
    releaseLeaf();

    // Filter skips 'skip-me', loops to reader.next() on discarded stream, and exits cleanly.
    expect(await pending).toEqual({ done: true, value: undefined });
    host.cancel(call);
    host.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(bgErrors).toHaveLength(0);
    expect(reachedEof).toBe(false);
    expect(finallyRan).toBe(true);
  });

  it('keeps producer.signal strictly bound to request/call abort while producer.disposeSignal tracks stream disposal', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<string, never> }>();

    let capturedProducer: StreamScope | null = null;

    const compiled = compile(space.compose('signal-separation', {
      request: {},
      response: { stream: required },
      stages: [space.stage.terminal({
        name: 'signal-source',
        response: { stream: required },
        execute: async (_req, scope) => ({
          stream: createStream(scope, producer => {
            capturedProducer = producer;
            return (async function* () {
              yield ok('a');
              yield ok('b');
            })();
          }),
        }),
      })],
    }));

    // 1. reader.discard() aborts disposeSignal only; producer.signal remains unaborted until call cancel.
    const hostAc = new AbortController();
    const bg1: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: hostAc.signal, waitUntil: p => { bg1.push(p); }, assertions: true });
    const call1 = host1.run(compiled, {}, {});
    const { stream: s1 } = await call1;
    const r1 = host1.open(s1);
    expect(await r1.next()).toEqual({ done: false, value: ok('a') });

    expect(capturedProducer!.signal.aborted).toBe(false);
    expect(capturedProducer!.disposeSignal.aborted).toBe(false);

    r1.discard();
    expect(capturedProducer!.disposeSignal.aborted).toBe(true);
    expect(capturedProducer!.signal.aborted).toBe(false);

    host1.cancel(call1);
    expect(capturedProducer!.signal.aborted).toBe(true);
    host1.close();
    await Promise.allSettled(bg1);

    // 2. Host signal abort aborts producer.signal immediately without triggering disposeSignal until discard.
    capturedProducer = null;
    const hostAc2 = new AbortController();
    const bg2: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: hostAc2.signal, waitUntil: p => { bg2.push(p); }, assertions: true });
    const call2 = host2.run(compiled, {}, {});
    const { stream: s2 } = await call2;
    const r2 = host2.open(s2);
    expect(await r2.next()).toEqual({ done: false, value: ok('a') });

    hostAc2.abort(new DOMException('client disconnected', 'AbortError'));
    expect(capturedProducer!.signal.aborted).toBe(true);
    expect(capturedProducer!.disposeSignal.aborted).toBe(false);

    r2.discard();
    expect(capturedProducer!.disposeSignal.aborted).toBe(true);
    host2.cancel(call2);
    host2.close();
    await Promise.allSettled(bg2);
  });
});
