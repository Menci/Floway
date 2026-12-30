import { describe, expect, it } from 'vitest';

import type { BackgroundErrorSource } from '../src/core/scope.ts';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineBranch,
  defineSpace,
  defineStep,
  defineTerminal,
  err,
  isResource,
  isStream,
  ok,
  required,
  transformStream,
} from '../src/index.ts';
import type { Result, Stream, StreamReader } from '../src/index.ts';

describe('Floway Stream and StreamReader semantics', () => {
  it('collects incrementally, discards remaining source early to return a scalar while drain runs, and converts live stream panic to stage panic', async () => {
    const space = defineSpace<
      { mode: 'early-discard' | 'live-panic' },
      { stream: Stream<string, string>; text: string }
    >();

    const livePanic = new Error('live-stream-boom');
    let sourceDrained = false;
    let sourceYieldedAfterLimit = 0;

    const collector = defineStep({
      name: 'collector',
      response: {
        needs: { stream: required<Stream<string, string>>() },
        consumes: ['stream'],
        provides: { text: required<string>() },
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

    const producer = defineTerminal({
      name: 'source',
      request: { mode: required<'early-discard' | 'live-panic'>() },
      response: { stream: required<Stream<string, string>>() },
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

    const compiled = compile(compose({
      name: 'collector-pipeline',
      spaces: [space],
      request: { mode: required },
      response: { text: required },
      stages: [collector, producer],
    }));

    // 1. Early discard returns scalar while background drain pulls the remaining frames and runs finally.
    const bg: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call1 = host1.run(compiled, { mode: 'early-discard' }, {});
    expect(await call1).toEqual({ text: 'AB' });
    host1.cancel(call1);
    host1.close();
    const settled = await Promise.allSettled(bg);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(sourceDrained).toBe(true);
    expect(sourceYieldedAfterLimit).toBe(2);

    // 2. Live stream panic converts directly into a stage panic.
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call2 = host2.run(compiled, { mode: 'live-panic' }, {});
    await expect(call2).rejects.toBe(livePanic);
    host2.cancel(call2);
    host2.close();
  });

  it('folds multi-round ReAct calls inside a stream producer using polymorphic next, enforces producer child call cancel, and propagates round-2 panics as stream panics', async () => {
    type ReactMode = 'ok' | 'round2-panic' | 'forget-cancel';
    const space = defineSpace<
      { round: number; mode: ReactMode },
      { stream: Stream<string, never> }
    >();

    const round2Panic = new Error('round2-upstream-panic');

    const hostedTools = defineStep({
      name: 'hosted-tools',
      request: {
        needs: { round: required<number>(), mode: required<ReactMode>() },
        provides: { round: required<number>() },
      },
      response: {
        needs: { stream: required<Stream<string, never>>() },
        provides: { stream: required<Stream<string, never>>() },
      },
      execute: async (req, scope) => {
        const round1 = await scope.next(req);
        const folded = createStream(scope, async function* (producer) {
          const reader = producer.open(round1.stream);
          let needRound2 = false;
          for await (const item of reader) {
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
        }, { moveResources: [round1.stream] });
        return { ...round1, stream: folded };
      },
    });

    const upstream = defineTerminal({
      name: 'upstream',
      request: { round: required<number>(), mode: required<ReactMode>() },
      response: { stream: required<Stream<string, never>>() },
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

    const compiled = compile(compose({
      name: 'hosted-tools-react',
      spaces: [space],
      request: { round: required, mode: required },
      response: { stream: required },
      stages: [hostedTools, upstream],
    }));

    // 1. Clean 2-round fold.
    const hostOk = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const callOk = hostOk.run(compiled, { round: 1, mode: 'ok' }, {});
    const resOk = await callOk;
    const chunks: string[] = [];
    for await (const item of hostOk.open(resOk.stream)) {
      chunks.push(item.value);
    }
    hostOk.cancel(callOk);
    hostOk.close();
    expect(chunks).toEqual(['r1-part', 'r2-final']);

    // 2. Round-2 child panic propagates as a stream panic.
    const hostPanic = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const callPanic = hostPanic.run(compiled, { round: 1, mode: 'round2-panic' }, {});
    const resPanic = await callPanic;
    const readerPanic = hostPanic.open(resPanic.stream);
    expect(await readerPanic.next()).toEqual({ done: false, value: ok('r1-part') });
    await expect(readerPanic.next()).rejects.toBe(round2Panic);
    hostPanic.cancel(callPanic);
    hostPanic.close();

    // 3. Forgetting to cancel producer child call triggers leak panic at stream completion.
    const bgLeak: Promise<unknown>[] = [];
    const hostLeak = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgLeak.push(p); } });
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
    const targetPipe = compose({
      name: 'branch-target',
      spaces: [branchSpace],
      request: { seed: required },
      response: { stream: required },
      stages: [defineTerminal({
        name: 'branch-target',
        request: { seed: required<string>() },
        response: { stream: required<Stream<string, never>>() },
        execute: async (req, scope) => ({
          stream: createStream(scope, async function* () {
            yield ok(`target:${req.seed}`);
          }),
        }),
      })],
    });
    const branchProducer = defineBranch({
      name: 'branch-producer-stage',
      request: { seed: required<string>() },
      shortCircuit: { stream: required<Stream<string, never>>() },
      to: {
        target: {
          request: { provides: { seed: required<string>() } },
          response: { needs: { stream: required<Stream<string, never>>() } },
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
    const branchProducerCompiled = compile(compose({
      name: 'branch-producer',
      spaces: [branchSpace],
      request: { seed: required },
      response: { stream: required },
      stages: [branchProducer.to({ target: targetPipe })],
    }));

    const hostBranch = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const callBranch = hostBranch.run(branchProducerCompiled, { seed: 'A' }, {});
    const resBranch = await callBranch;
    const branchChunks: string[] = [];
    for await (const item of hostBranch.open(resBranch.stream)) {
      branchChunks.push(item.value);
    }
    hostBranch.cancel(callBranch);
    hostBranch.close();
    expect(branchChunks).toEqual(['head:A', 'target:A+1']);
  });

  it('drains guard tail after yield Err -> reader.discard() when encoder returns normally on terminal Err', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<string, string> }>();
    const trace: string[] = [];

    const encoder = defineStep({
      name: 'encoder',
      response: {
        needs: { stream: required<Stream<string, string>>() },
        provides: { stream: required<Stream<string, string>>() },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const encoded = createStream(scope, async function* (producer) {
          const reader = producer.open(res.stream);
          for await (const item of reader) {
            if (!item.ok) {
              yield ok(`ERR_BYTES:${item.error}`);
              // Return normally without calling reader.discard(); holder exit drains guard tail.
              return;
            }
            yield ok(`DATA:${item.value}`);
          }
        }, { moveResources: [res.stream] });
        return { ...res, stream: encoded };
      },
    });

    const guard = defineStep({
      name: 'guard',
      response: {
        needs: { stream: required<Stream<string, string>>() },
        provides: { stream: required<Stream<string, string>>() },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const guarded = createStream(scope, async function* (producer) {
          const reader = producer.open(res.stream);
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
        }, { moveResources: [res.stream] });
        return { ...res, stream: guarded };
      },
    });

    const source = defineTerminal({
      name: 'source',
      response: { stream: required<Stream<string, string>>() },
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

    const compiled = compile(compose({
      name: 'guard-drain',
      spaces: [space],
      request: {},
      response: { stream: required },
      stages: [encoder, guard, source],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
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
    expect(trace).toEqual(['guard-resumed-after-yield-err', 'guard-finally', 'source-finally']);
  });

  it('routes background drain panic to onBackgroundError with original error without rejecting waitUntil while client delivery succeeds', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<number, never>; scalar: number }>();
    const cause = new Error('tcp-reset');
    const drainBoom = new Error('background-drain-panic', { cause });

    const discarder = defineStep({
      name: 'discarder',
      response: {
        needs: { stream: required<Stream<number, never>>() },
        consumes: ['stream'],
        provides: { scalar: required<number>() },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { stream, ...rest } = res;
        const reader = scope.open(stream);
        const first = await reader.next();
        reader.discard();
        return { ...rest, scalar: first.done ? -1 : first.value.value };
      },
    });

    const source = defineTerminal({
      name: 'source',
      response: { stream: required<Stream<number, never>>() },
      execute: async (_req, scope) => ({
        stream: createStream(scope, async function* () {
          yield ok(10);
          throw drainBoom;
        }),
      }),
    });

    const compiled = compile(compose({
      name: 'drain-panic',
      spaces: [space],
      request: {},
      response: { scalar: required },
      stages: [discarder, source],
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: Array<{ error: unknown; source: BackgroundErrorSource }> = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      onBackgroundError: (error, source) => { bgErrors.push({ error, source }); },
    });

    const call = host.run(compiled, {}, {});
    expect(await call).toEqual({ scalar: 10 });
    host.cancel(call);
    host.close();

    const settled = await Promise.allSettled(bg);
    expect(settled).toEqual([{ status: 'fulfilled', value: undefined }]);
    expect(bgErrors.some(e => e.error === drainBoom && (e.error as Error).cause === cause && e.source === 'resource-dispose')).toBe(true);
  });

  it('delivers queued reader.next() reads normally after discard, drains afterward, and fails subsequent reads on custody', async () => {
    const space = defineSpace<Record<never, never>, { stream: Stream<number, never> }>();
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve; });
    const pulled: number[] = [];
    let drained = false;

    const source = defineTerminal({
      name: 'queued-source',
      response: { stream: required<Stream<number, never>>() },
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

    const compiled = compile(compose({ name: 'queued-reads', spaces: [space], request: {}, response: { stream: required }, stages: [source] }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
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
    expect(pulled).toEqual([1, 2, 3]);
    expect(drained).toBe(true);

    // (a) Queued read that panics after reader.discard() delivers to queued read and is NOT double-reported to waitUntil.
    const queuedPanic = new Error('queued-read-panic');
    let releasePanic!: () => void;
    const panicGate = new Promise<void>(resolve => { releasePanic = resolve; });
    const panicCompiled = compile(compose({
      name: 'queued-panic',
      spaces: [space],
      request: {},
      response: { stream: required },
      stages: [defineTerminal({
        name: 'panic-source',
        response: { stream: required<Stream<number, never>>() },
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
    const twoCompiled = compile(compose({
      name: 'two-queued',
      spaces: [space],
      request: {},
      response: { stream: required },
      stages: [defineTerminal({
        name: 'two-queued-source',
        response: { stream: required<Stream<number, never>>() },
        execute: async (_req, scope) => ({
          stream: createStream(scope, async function* () {
            await twoGate;
            throw twoBoom;
          }),
        }),
      })],
    }));

    const hostTwo = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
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

  it('panics on yielding after Err and enforces for-await early break cleanup vs holder-exit leak panic', async () => {
    type InvariantMode = 'yield-after-err' | 'early-break-leak';
    const space = defineSpace<{ mode: InvariantMode }, { ok: boolean; stream?: Stream<number, string> }>();

    const yieldAfterErrStage = defineTerminal({
      name: 'yield-after-err',
      request: { mode: required<InvariantMode>() },
      response: { ok: required<boolean>() },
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
      },
    });

    const compiled = compile(compose({
      name: 'stream-invariants',
      spaces: [space],
      request: { mode: required },
      response: { ok: required },
      stages: [yieldAfterErrStage],
    }));

    const cases: Array<['yield-after-err' | 'early-break-leak', RegExp]> = [
      ['yield-after-err', /after terminal Err/],
      ['early-break-leak', /unfulfilled resource custody/],
    ];

    for (const [mode, pattern] of cases) {
      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compiled, { mode }, {});
      await expect(call).rejects.toThrow(pattern);
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
    }
  });

  it('aborts child call signal before draining active streams on abnormal stage exit and host cancel', async () => {
    const space = defineSpace<
      { readonly mode: 'throw' | 'host-cancel' },
      { readonly stream: Stream<string, 'aborted'> }
    >();

    let leafPullsAfterFirst = 0;
    let leafSawAborted = false;
    let leafFinallyRan = false;
    const boom = new Error('outer stage threw after opening stream');

    const outer = defineStep({
      name: 'outer-step',
      request: { needs: { mode: required<'throw' | 'host-cancel'>() } },
      response: { needs: { stream: required<Stream<string, 'aborted'>>() } },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        if (req.mode === 'throw') {
          const reader = scope.open(res.stream);
          expect(await reader.next()).toEqual({ done: false, value: ok('first') });
          throw boom;
        }
        return res;
      },
    });

    const leaf = defineTerminal({
      name: 'leaf-stream',
      request: { mode: required<'throw' | 'host-cancel'>() },
      response: { stream: required<Stream<string, 'aborted'>>() },
      execute: async (_req, scope) => ({
        stream: createStream<Result<string, 'aborted'>>(scope, producer => (async function* () {
          try {
            yield ok('first');
            if (producer.signal.aborted) {
              leafSawAborted = true;
              yield err('aborted');
              return;
            }
            leafPullsAfterFirst += 1;
            yield ok('never-reached');
          } finally {
            leafFinallyRan = true;
          }
        })()),
      }),
    });

    const compiled = compile(compose({
      name: 'abort-before-dispose',
      spaces: [space],
      request: { mode: required },
      response: { stream: required },
      stages: [outer, leaf],
    }));

    // 1. Abnormal stage exit: cleanupScopeAbnormalExit aborts child call before discarding owned active stream.
    const throwBg: Promise<unknown>[] = [];
    const throwHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { throwBg.push(p); } });
    const throwCall = throwHost.run(compiled, { mode: 'throw' }, {});
    await expect(throwCall).rejects.toBe(boom);
    throwHost.cancel(throwCall);
    throwHost.close();
    await throwHost.drainBackground();
    await Promise.allSettled(throwBg);

    expect(leafPullsAfterFirst).toBe(0);
    expect(leafSawAborted).toBe(true);
    expect(leafFinallyRan).toBe(true);

    // 2. Host cancel: cancel(call) aborts child call signal before discarding transferred active stream.
    leafPullsAfterFirst = 0;
    leafSawAborted = false;
    leafFinallyRan = false;

    const cancelBg: Promise<unknown>[] = [];
    const cancelHost = createHostScope({ signal: new AbortController().signal, waitUntil: p => { cancelBg.push(p); } });
    const cancelCall = cancelHost.run(compiled, { mode: 'host-cancel' }, {});
    const { stream } = await cancelCall;
    const cancelReader = cancelHost.open(stream);
    expect(await cancelReader.next()).toEqual({ done: false, value: ok('first') });
    cancelHost.cancel(cancelCall);
    cancelHost.close();
    await cancelHost.drainBackground();
    await Promise.allSettled(cancelBg);

    expect(leafPullsAfterFirst).toBe(0);
    expect(leafSawAborted).toBe(true);
    expect(leafFinallyRan).toBe(true);
  });

  it('disposes unopened streams (including moved sources) without invoking factories while cleaning up custody cleanly', async () => {
    const space = defineSpace<Record<never, never>, { readonly ok: boolean }>();

    let rawFactoryCalls = 0;
    let sourceFactoryCalls = 0;
    let midTransformCalls = 0;
    let outerTransformCalls = 0;
    let readerNeverPulledCalls = 0;

    const stage = defineTerminal({
      name: 'discard-unopened-streams',
      response: { ok: required<boolean>() },
      execute: async (_req, scope) => {
        // (a) scope.discard(unopenedStream) never calls the createStream factory.
        const unopened = createStream(scope, () => {
          rawFactoryCalls += 1;
          return (async function* () {
            yield ok('never');
          })();
        });
        scope.discard(unopened);

        // Opened reader discarded before any reader.next() also never calls the factory.
        const openedUnpulled = createStream(scope, () => {
          readerNeverPulledCalls += 1;
          return (async function* () {
            yield ok('never');
          })();
        });
        const reader = scope.open(openedUnpulled);
        reader.discard();

        // (b) Discarding an unopened stream with moved sources skips every factory
        // and cleans up all moved custody.
        const source = createStream(scope, () => {
          sourceFactoryCalls += 1;
          return (async function* () {
            yield ok('source');
          })();
        });
        const mid = createStream(scope, producer => {
          midTransformCalls += 1;
          const r = producer.open(source);
          return (async function* () {
            for await (const item of r) yield item;
          })();
        }, { moveResources: [source] });
        const outer = createStream(scope, producer => {
          outerTransformCalls += 1;
          const r = producer.open(mid);
          return (async function* () {
            for await (const item of r) yield item;
          })();
        }, { moveResources: [mid] });
        scope.discard(outer);
        expect(() => scope.open(source)).toThrow(/unopened custody/);
        expect(() => scope.discard(source)).toThrow(/active custody/);

        return { ok: true };
      },
    });

    const compiled = compile(compose({
      name: 'unopened-stream-discard',
      spaces: [space],
      request: {},
      response: { ok: required },
      stages: [stage],
    }));

    const bg: Promise<unknown>[] = [];
    const bgErrors: unknown[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
      onBackgroundError: error => { bgErrors.push(error); },
    });
    const call = host.run(compiled, {}, {});
    expect(await call).toEqual({ ok: true });
    host.cancel(call);
    host.close();
    await host.drainBackground();

    expect(rawFactoryCalls).toBe(0);
    expect(readerNeverPulledCalls).toBe(0);
    expect(sourceFactoryCalls).toBe(0);
    expect(midTransformCalls).toBe(0);
    expect(outerTransformCalls).toBe(0);
    expect(bg).toHaveLength(0);
    expect(bgErrors).toHaveLength(0);
  });

  it('transfers a host-created inbound Stream into host.run() and supports producer.run()/cancel() across the connection lifecycle', async () => {
    const connSpace = defineSpace<
      { readonly messages: Stream<string> },
      { readonly messages: Stream<string> }
    >();
    const turnSpace = defineSpace<
      { readonly prompt: string },
      { readonly reply: Stream<string> }
    >();

    const turnPipeline = compile(compose({
      name: 'ws-turn',
      spaces: [turnSpace],
      request: { prompt: required },
      response: { reply: required },
      stages: [defineTerminal({
        name: 'echo-turn',
        request: { prompt: required<string>() },
        response: { reply: required<Stream<string>>() },
        execute: async (req, scope) => ({
          reply: createStream(scope, async function* () {
            yield ok(`reply:${req.prompt}`);
          }),
        }),
      })],
    }));

    const connPipeline = compile(compose({
      name: 'ws-conn',
      spaces: [connSpace],
      request: { messages: required },
      response: { messages: required },
      stages: [defineTerminal({
        name: 'ws-loop',
        request: { messages: required<Stream<string>>() },
        response: { messages: required<Stream<string>>() },
        execute: async (req, scope) => {
          const inboundMessages = req.messages;
          return {
            messages: createStream(scope, producer => (async function* () {
              const reader = producer.open(inboundMessages);
              try {
                for await (const item of reader) {
                  const turnCall = producer.run(turnPipeline, { prompt: item.value }, {});
                  try {
                    const turnRes = await turnCall;
                    for await (const reply of producer.open(turnRes.reply)) {
                      yield reply;
                    }
                  } finally {
                    producer.cancel(turnCall);
                  }
                }
              } finally {
                reader.discard();
              }
            })(), { moveResources: [inboundMessages] }),
          };
        },
      })],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
    });
    const inbound = createStream(host, async function* () {
      yield ok('hello');
      yield ok('world');
    });
    const call = host.run(connPipeline, { messages: inbound }, {});
    const res = await call;
    const out: string[] = [];
    for await (const item of host.open(res.messages)) {
      out.push(item.value);
    }
    host.cancel(call);
    host.close();
    await Promise.all(bg);

    expect(out).toEqual(['reply:hello', 'reply:world']);
  });

  it('adopts a pending child call via createStream({ moveCalls }), isolates late call panics, and cancels moved calls on unopened dispose or parent abort', async () => {
    type Mode = 'pending' | 'panic' | 'unopened-dispose' | 'parent-abort';
    const space = defineSpace<
      { readonly mode: Mode },
      { readonly stream: Stream<string, string> }
    >();

    let releaseUpstream!: () => void;
    let upstreamGate = new Promise<void>(resolve => { releaseUpstream = resolve; });
    let upstreamAborted = false;

    const earlyWrapper = defineStep({
      name: 'early-wrapper',
      request: { needs: { mode: required<Mode>() } },
      response: {
        needs: { stream: required<Stream<string, string>>() },
        provides: { stream: required<Stream<string, string>>() },
      },
      shortCircuit: {
        stream: required<Stream<string, string>>(),
      },
      execute: async (req, scope) => {
        const call = scope.next(req);
        const stream = createStream(scope, producer => (async function* () {
          let innerReader: StreamReader<string, string> | null = null;
          try {
            yield ok('prelude');
            if (producer.signal.aborted) {
              yield err('aborted');
              return;
            }
            let settled: { readonly stream: Stream<string, string> };
            try {
              settled = await call;
            } catch (panic) {
              yield ok(`caught:${panic instanceof Error ? panic.message : String(panic)}`);
              return;
            }
            innerReader = producer.open(settled.stream);
            for await (const item of innerReader) {
              yield item;
            }
            innerReader = null;
          } finally {
            producer.cancel(call);
            innerReader?.discard();
          }
        })(), { moveCalls: [call] });
        return { stream };
      },
    });

    const upstream = defineTerminal({
      name: 'slow-upstream',
      request: { mode: required<Mode>() },
      response: { stream: required<Stream<string, string>>() },
      execute: async (req, scope) => {
        if (req.mode === 'pending' || req.mode === 'unopened-dispose' || req.mode === 'parent-abort') {
          await new Promise<void>(resolve => {
            if (scope.signal.aborted) {
              upstreamAborted = true;
              resolve();
              return;
            }
            const onAbort = (): void => {
              upstreamAborted = true;
              resolve();
            };
            scope.signal.addEventListener('abort', onAbort, { once: true });
            void upstreamGate.then(() => {
              scope.signal.removeEventListener('abort', onAbort);
              resolve();
            });
          });
        }
        if (req.mode === 'panic') throw new Error('late-upstream-boom');
        return {
          stream: createStream(scope, async function* () {
            yield ok('chunk-1');
            yield ok('chunk-2');
          }),
        };
      },
    });

    const compiled = compile(compose({
      name: 'stream-move-calls',
      spaces: [space],
      request: { mode: required },
      response: { stream: required },
      stages: [earlyWrapper, upstream],
    }));

    const bg1: Promise<unknown>[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg1.push(p); } });
    const c1 = host1.run(compiled, { mode: 'pending' }, {});
    const r1 = host1.open((await c1).stream);
    expect(await r1.next()).toEqual({ done: false, value: ok('prelude') });
    const nextPull = r1.next();
    releaseUpstream();
    expect(await nextPull).toEqual({ done: false, value: ok('chunk-1') });
    expect(await r1.next()).toEqual({ done: false, value: ok('chunk-2') });
    expect(await r1.next()).toEqual({ done: true, value: undefined });
    host1.cancel(c1);
    host1.close();
    await Promise.all(bg1);

    const bg2: Promise<unknown>[] = [];
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg2.push(p); } });
    const c2 = host2.run(compiled, { mode: 'panic' }, {});
    const panicItems: string[] = [];
    for await (const item of host2.open((await c2).stream)) {
      if (item.ok) panicItems.push(item.value);
    }
    expect(panicItems).toEqual(['prelude', 'caught:late-upstream-boom']);
    host2.cancel(c2);
    host2.close();
    await Promise.all(bg2);

    upstreamAborted = false;
    upstreamGate = new Promise<void>(resolve => { releaseUpstream = resolve; });
    const bg3: Promise<unknown>[] = [];
    const host3 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg3.push(p); } });
    const c3 = host3.run(compiled, { mode: 'unopened-dispose' }, {});
    const res3 = await c3;
    host3.discard(res3.stream);
    expect(upstreamAborted).toBe(true);
    host3.cancel(c3);
    host3.close();
    await Promise.all(bg3);

    upstreamAborted = false;
    upstreamGate = new Promise<void>(resolve => { releaseUpstream = resolve; });
    const abortController = new AbortController();
    const bg4: Promise<unknown>[] = [];
    const host4 = createHostScope({ signal: abortController.signal, waitUntil: p => { bg4.push(p); } });
    const c4 = host4.run(compiled, { mode: 'parent-abort' }, {});
    const r4 = host4.open((await c4).stream);
    expect(await r4.next()).toEqual({ done: false, value: ok('prelude') });
    abortController.abort();
    expect(upstreamAborted).toBe(true);
    expect(await r4.next()).toEqual({ done: false, value: err('aborted') });
    host4.cancel(c4);
    r4.discard();
    host4.close();
    await Promise.all(bg4);
  });
});

describe('transformStream', () => {
  it('transforms, drops, multi-emits, and preserves passthrough Ok item identity', async () => {
    const space = defineSpace<Record<never, never>, { readonly stream: Stream<string, never> }>();
    const unchangedItem = ok('keep');

    const pipeline = compile(compose({
      name: 'transform-basic',
      spaces: [space],
      request: {},
      response: { stream: required },
      stages: [
        defineStep({
          name: 'transform',
          response: {
            needs: { stream: required<Stream<string, never>>() },
            provides: { stream: required<Stream<string, never>>() },
          },
          execute: async (req, scope) => {
            const res = await scope.next(req);
            const transformed = transformStream(scope, res.stream, (value, ctrl) => {
              if (value === 'drop') return;
              if (value === 'split') {
                ctrl.emit('part-1');
                ctrl.emit('part-2');
                return;
              }
              ctrl.emit(value === 'keep' ? value : value.toUpperCase());
            });
            return { ...res, stream: transformed };
          },
        }),
        defineTerminal({
          name: 'source',
          response: { stream: required<Stream<string, never>>() },
          execute: async (_req, scope) => ({
            stream: createStream(scope, async function* () {
              yield unchangedItem;
              yield ok('drop');
              yield ok('split');
              yield ok('loud');
            }),
          }),
        }),
      ],
    }));

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(pipeline, {}, {});
    const res = await call;
    const observed: Array<Result<string, never>> = [];
    for await (const item of host.open(res.stream)) {
      observed.push(item);
    }
    host.cancel(call);
    host.close();

    expect(observed[0]).toBe(unchangedItem);
    expect(observed).toEqual([ok('keep'), ok('part-1'), ok('part-2'), ok('LOUD')]);

    // Contextual typing supports changing TIn -> TOut and widening EIn -> EIn | EOut.
    const hostTyped = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const numbers = createStream(hostTyped, async function* () {
      yield ok('hi');
      yield ok('world');
    });
    const lengths: Stream<number, 'too-long'> = transformStream(hostTyped, numbers, (value, ctrl) => {
      if (value.length > 4) {
        ctrl.fail('too-long');
        return;
      }
      ctrl.emit(value.length);
    });
    const typedObserved: Array<Result<number, 'too-long'>> = [];
    for await (const item of hostTyped.open(lengths)) {
      typedObserved.push(item);
    }
    hostTyped.close();
    expect(typedObserved).toEqual([ok(2), err('too-long')]);
  });

  it('aborts with terminal Err via fail(), delivers preceding emits, stops upstream reads, and discards source reader', async () => {
    const space = defineSpace<Record<never, never>, { readonly stream: Stream<string, string> }>();
    const trace: string[] = [];

    const pipeline = compile(compose({
      name: 'transform-fail',
      spaces: [space],
      request: {},
      response: { stream: required },
      stages: [
        defineStep({
          name: 'downstream-stops-on-err',
          response: {
            needs: { stream: required<Stream<string, string>>() },
            provides: { stream: required<Stream<string, string>>() },
          },
          execute: async (req, scope) => {
            const res = await scope.next(req);
            const wrapped = createStream(scope, async function* (producer) {
              const reader = producer.open(res.stream);
              for await (const item of reader) {
                if (!item.ok) {
                  yield ok(`ERR:${item.error}`);
                  return;
                }
                yield item;
              }
            }, { moveResources: [res.stream] });
            return { ...res, stream: wrapped };
          },
        }),
        defineStep({
          name: 'guard',
          response: {
            needs: { stream: required<Stream<string, string>>() },
            provides: { stream: required<Stream<string, string>>() },
          },
          execute: async (req, scope) => {
            const res = await scope.next(req);
            const guarded = transformStream(scope, res.stream, (value, ctrl) => {
              if (value === 'bad') {
                ctrl.emit('before-fail');
                ctrl.fail('overflow');
                return;
              }
              ctrl.emit(value);
            });
            return { ...res, stream: guarded };
          },
        }),
        defineTerminal({
          name: 'source',
          response: { stream: required<Stream<string, string>>() },
          execute: async (_req, scope) => ({
            stream: createStream(scope, async function* () {
              try {
                yield ok('good');
                yield ok('bad');
                trace.push('source-yielded-tail');
                yield ok('after-bad');
              } finally {
                trace.push('source-finally');
              }
            }),
          }),
        }),
      ],
    }));

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(pipeline, {}, {});
    const res = await call;
    const output: string[] = [];
    for await (const item of host.open(res.stream)) {
      if (item.ok) output.push(item.value);
    }
    host.cancel(call);
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(output).toEqual(['good', 'before-fail', 'ERR:overflow']);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(trace).toEqual(['source-yielded-tail', 'source-finally']);
  });

  it('ends cleanly via end(), delivers preceding emits, stops upstream reads, and discards source reader', async () => {
    const trace: string[] = [];
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });

    const source = createStream(host, async function* () {
      try {
        yield ok('a');
        yield ok('stop');
        trace.push('source-yielded-tail');
        yield ok('never-seen');
      } finally {
        trace.push('source-finally');
      }
    });
    const stopped = transformStream(host, source, (value, ctrl) => {
      if (value === 'stop') {
        ctrl.emit('error-event');
        ctrl.end();
        return;
      }
      ctrl.emit(value);
    });

    const observed: Array<Result<string, never>> = [];
    for await (const item of host.open(stopped)) {
      observed.push(item);
    }
    host.close();
    const settled = await Promise.allSettled(bg);

    expect(observed).toEqual([ok('a'), ok('error-event')]);
    expect(settled.every(r => r.status === 'fulfilled')).toBe(true);
    expect(trace).toEqual(['source-yielded-tail', 'source-finally']);
  });

  it('forwards upstream Err verbatim, propagates transform panics, and rejects controller writes after end or fail', async () => {
    const hostErr = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const upstreamErr = err('upstream-failure');
    let transformCallsOnErr = 0;
    const errSource = createStream<Result<string, string>>(hostErr, async function* () {
      yield ok('first');
      yield upstreamErr;
    });
    const passthrough = transformStream(hostErr, errSource, (value, ctrl) => {
      transformCallsOnErr += 1;
      ctrl.emit(value);
    });
    const errObserved: Array<Result<string, string>> = [];
    for await (const item of hostErr.open(passthrough)) {
      errObserved.push(item);
    }
    hostErr.close();
    expect(transformCallsOnErr).toBe(1);
    expect(errObserved[0]).toEqual(ok('first'));
    expect(errObserved[1]).toBe(upstreamErr);

    let panicSourceFinally = false;
    const panicError = new TypeError('invalid-sequence');
    const bgPanic: Promise<unknown>[] = [];
    const hostPanic = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bgPanic.push(p); } });
    const panicSource = createStream(hostPanic, async function* () {
      try {
        yield ok('ok-item');
        yield ok('boom');
      } finally {
        panicSourceFinally = true;
      }
    });
    const panicking = transformStream(hostPanic, panicSource, (value, ctrl) => {
      if (value === 'boom') throw panicError;
      ctrl.emit(value);
    });
    const panicReader = hostPanic.open(panicking);
    expect(await panicReader.next()).toEqual({ done: false, value: ok('ok-item') });
    await expect(panicReader.next()).rejects.toBe(panicError);
    hostPanic.close();
    await Promise.allSettled(bgPanic);
    expect(panicSourceFinally).toBe(true);

    for (const misuse of ['emit-after-fail', 'fail-after-end', 'end-after-end'] as const) {
      const hostMisuse = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
      const src = createStream<Result<string, string>>(hostMisuse, async function* () {
        yield ok('x');
      });
      const bad = transformStream(hostMisuse, src, (_value, ctrl) => {
        if (misuse === 'emit-after-fail') {
          ctrl.fail('e');
          ctrl.emit('stray');
        } else if (misuse === 'fail-after-end') {
          ctrl.end();
          ctrl.fail('e');
        } else {
          ctrl.end();
          ctrl.end();
        }
      });
      const reader = hostMisuse.open(bad);
      await expect(reader.next()).rejects.toThrow();
      hostMisuse.close();
    }
  });

  it('moves source custody immediately and disposes unopened without invoking source factory', () => {
    let sourceFactoryCalls = 0;
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });

    const source = createStream(host, () => {
      sourceFactoryCalls += 1;
      return (async function* () {
        yield ok('never');
      })();
    });
    const transformed = transformStream(host, source, (value, ctrl) => {
      ctrl.emit(value);
    });

    expect(() => host.open(source)).toThrow();
    expect(() => host.discard(source)).toThrow();

    host.discard(transformed);
    host.close();

    expect(sourceFactoryCalls).toBe(0);
  });

  it('passes producer scope to onDisposeUnopened before cleaning remaining moved resources without invoking outer factory', async () => {
    // 1. onDisposeUnopened(producer) can open and drain a moved stream while outer factory never runs.
    let outerFactoryCalls = 0;
    const drainedItems: string[] = [];
    const host1 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const inner1 = createStream<Result<string, never>>(host1, () => (async function* () {
      yield ok('a');
      yield ok('b');
    })());
    const outer1 = createStream<Result<string, never>>(host1, () => {
      outerFactoryCalls += 1;
      return (async function* () {
        yield ok('never');
      })();
    }, {
      moveResources: [inner1],
      onDisposeUnopened: async producer => {
        const reader = producer.open(inner1);
        try {
          for await (const item of reader) {
            if (item.ok) drainedItems.push(item.value);
          }
        } finally {
          reader.discard();
        }
      },
    });
    host1.discard(outer1);
    host1.close();
    await host1.drainBackground();
    expect(outerFactoryCalls).toBe(0);
    expect(drainedItems).toEqual(['a', 'b']);

    // 2. Returning without touching moved resources lets stream disposal discard them automatically.
    let inner2FactoryCalls = 0;
    let inner2DisposedUnopened = false;
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const inner2 = createStream<Result<string, never>>(host2, () => {
      inner2FactoryCalls += 1;
      return (async function* () { yield ok('never'); })();
    }, {
      onDisposeUnopened: () => { inner2DisposedUnopened = true; },
    });
    const outer2 = createStream<Result<string, never>>(host2, () => (async function* () {
      yield ok('never');
    })(), {
      moveResources: [inner2],
      onDisposeUnopened: () => {},
    });
    host2.discard(outer2);
    host2.close();
    await host2.drainBackground();
    expect(inner2FactoryCalls).toBe(0);
    expect(inner2DisposedUnopened).toBe(true);

    // 3. Opening a moved resource inside onDisposeUnopened without discarding it reports a custody leak.
    const bgErrors3: unknown[] = [];
    const host3 = createHostScope({
      signal: new AbortController().signal,
      waitUntil: () => {},
      onBackgroundError: err => { bgErrors3.push(err); },
    });
    const inner3 = createStream<Result<string, never>>(host3, () => (async function* () {
      yield ok('x');
    })());
    const outer3 = createStream<Result<string, never>>(host3, () => (async function* () {
      yield ok('never');
    })(), {
      moveResources: [inner3],
      onDisposeUnopened: async producer => {
        producer.open(inner3);
      },
    });
    host3.discard(outer3);
    host3.close();
    await host3.drainBackground();
    expect(bgErrors3).toHaveLength(1);
    expect(bgErrors3[0]).toBeInstanceOf(Error);
  });
});
