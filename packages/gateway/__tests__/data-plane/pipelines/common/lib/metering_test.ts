import { describe, expect, it } from 'vitest';

import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../../../../src/data-plane/pipelines/common/lib/metering.ts';
import { gatewayCoreSpaces } from '../../../../../src/data-plane/pipelines/common/space.ts';
import { createRecordMeteringStage } from '../../../../../src/data-plane/pipelines/common/stages/record-metering.ts';
import { foldsExclusiveCacheTokens } from '../../../../../src/data-plane/shared/telemetry/usage.ts';
import { DumpAccumulator } from '../../../../../src/dump/accumulator.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUpstreamSnapshot,
} from '../test-fixtures.ts';
import {
  compile,
  createHostScope,
  createStream,
  err,
  isStream,
  ok,
  required,
} from '@floway-dev/pipeline';
import { jsonUpstreamError, upstreamOk } from '@floway-dev/upstream';

describe('egress metering stage', () => {
  it('computes streaming usage, reads TTFT from res["http.dialStartedAt"], uses UpstreamOk.usageModelKey, and feeds dump', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { bg.push(p); },
      true,
      undefined,
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({
      repo: baseEnv.repo,
      dump,
    });

    const space = gatewayCoreSpaces.openaiChatCompletions;
    const pipeline = space.compose('test:metering-stream', {
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRecordMeteringStage('openaiChatCompletions', {
          operation: 'chat',
          isFirstOutputToken: event =>
            'choices' in event && event.choices.some(c => typeof c.delta.content === 'string' && c.delta.content.length > 0),
          usage: {
            createStreamAccumulator: ctx => {
              let input = 0;
              let output = 0;
              let sawUsage = false;
              return {
                observe: event => {
                  if ('usage' in event && event.usage !== undefined && event.usage !== null) {
                    sawUsage = true;
                    input = event.usage.prompt_tokens;
                    output = event.usage.completion_tokens;
                  }
                },
                finish: ({ completedNormally }) => {
                  if (sawUsage) return [usageEntryFromTokenUsage(ctx.identity, { input, output })];
                  return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
                },
              };
            },
          },
        }),
        space.stage.terminal({
          name: 'test:mock-upstream',
          request: { upstream: required, model: required },
          response: { response: required, 'http.dialStartedAt': required },
          execute: async (_req, scope) => {
            const dialStartedAt = performance.now() - 42;
            const stream = createStream(scope, () => (async function* () {
              yield ok({
                id: 'c1',
                object: 'chat.completion.chunk' as const,
                created: 0,
                model: 'gpt-test',
                choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
              });
              yield ok({
                id: 'c2',
                object: 'chat.completion.chunk' as const,
                created: 0,
                model: 'gpt-test',
                choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
              });
            })());
            return {
              response: upstreamOk({ status: 200, headers: [] }, stream, 'gpt-test-fast'),
              'http.dialStartedAt': dialStartedAt,
            };
          },
        }),
      ],
    });

    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
    });
    const call = host.run(compile(pipeline), {
      upstream: makeTestUpstreamSnapshot({ id: 'up_1' }),
      model: makeTestUpstreamModel(),
      payload: { messages: [] },
    }, env.services);
    const res = await call;

    expect('http.dialStartedAt' in res).toBe(false);
    expect(res.response.ok).toBe(true);
    if (res.response.ok && isStream(res.response.value.value)) {
      for await (const _item of host.open(res.response.value.value)) {
        // drain to native done
      }
    }
    host.cancel(call);
    host.close();

    await dump.writeCaptured({
      status: 200,
      headers: [['content-type', 'text/event-stream']],
      rawCaptured: true,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.all(bg);

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.requests).toBe(1);
    expect(usageRows[0]!.modelKey).toBe('gpt-test-fast');
    expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'input_tokens', quantity: '10' }));
    expect(usageRows[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'output_tokens', quantity: '5' }));

    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]!.requests).toBe(1);
    expect(perfRows[0]!.ttftSamplesOk).toBe(1);
    expect(perfRows[0]!.tpotSamples).toBe(1);

    expect(baseEnv.dumpStubs.stored).toHaveLength(1);
    expect(baseEnv.dumpStubs.stored[0]!.record.meta.inputTokens).toBe(10);
    expect(baseEnv.dumpStubs.stored[0]!.record.meta.outputTokens).toBe(5);
    expect(baseEnv.dumpStubs.stored[0]!.record.meta.ttftMs).toBeGreaterThanOrEqual(40);
  });

  it('excludes rejected errors from perf, records http/transport errors, and preserves post-2xx extractFromError billing', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.openaiAudioTranscriptions;
    const upstream = makeTestUpstreamSnapshot({ id: 'up_audio' });
    const model = makeTestUpstreamModel({ id: 'whisper-1', kind: 'transcription', endpoints: { openaiAudioTranscriptions: {} } });

    const runAudioError = async (mode: 'rejected' | 'http' | 'transport-pre' | 'transport-post-2xx') => {
      await env.repo.performance.deleteAll();
      await env.repo.usage.deleteAll();
      const bg: Promise<unknown>[] = [];
      const pipeline = space.compose(`test:audio-${mode}`, {
        request: { upstream: required, model: required, payload: required },
        response: { response: required },
        stages: [
          createRecordMeteringStage('openaiAudioTranscriptions', {
            operation: 'audio_transcription',
            usage: {
              extractFromError: (_error, ctx) => (
                ctx.head !== null && ctx.head.status >= 200 && ctx.head.status < 300
                  ? [requestOnlyUsageEntry(ctx.identity)]
                  : []
              ),
            },
          }),
          space.stage.terminal({
            name: `test:${mode}`,
            response: { response: required },
            execute: async () => {
              if (mode === 'rejected') {
                return { response: err(jsonUpstreamError('rejected', 400, { error: { message: 'incompatible' } })) };
              }
              if (mode === 'http') {
                return { response: err(jsonUpstreamError('http', 503, { error: { message: 'busy' } })) };
              }
              if (mode === 'transport-pre') {
                return { response: err({ kind: 'transport' as const, error: new Error('dial refused') }) };
              }
              return {
                response: err({
                  kind: 'transport' as const,
                  error: new Error('mid-body reset'),
                  head: { status: 200, headers: [['content-type', 'application/json']] },
                }),
              };
            },
          }),
        ],
      });

      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compile(pipeline), { upstream, model, payload: { entries: [] } }, env.services);
      await call;
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
      return {
        perf: await env.repo.performance.listAll(),
        usage: await env.repo.usage.listAll(),
      };
    };

    const rejected = await runAudioError('rejected');
    expect(rejected.perf).toHaveLength(0);
    expect(rejected.usage).toHaveLength(0);

    const httpErr = await runAudioError('http');
    expect(httpErr.perf).toHaveLength(1);
    expect(httpErr.perf[0]!.errorsNoOutput).toBe(1);
    expect(httpErr.usage).toHaveLength(0);

    const transportPre = await runAudioError('transport-pre');
    expect(transportPre.perf).toHaveLength(1);
    expect(transportPre.perf[0]!.errorsNoOutput).toBe(1);
    expect(transportPre.usage).toHaveLength(0);

    const transportPost2xx = await runAudioError('transport-post-2xx');
    expect(transportPost2xx.perf).toHaveLength(1);
    expect(transportPost2xx.perf[0]!.errorsNoOutput).toBe(1);
    expect(transportPost2xx.usage).toHaveLength(1);
    expect(transportPost2xx.usage[0]!.requests).toBe(1);
  });

  it('does not mark a mid-pull disposed stream as completedNormally or succeeded, and resolves unopened dump metadata', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.openaiChatCompletions;
    const upstream = makeTestUpstreamSnapshot({ id: 'up_dispose' });
    const model = makeTestUpstreamModel();

    let finishStatus: { completedNormally: boolean; aborted: boolean; panicked: boolean } | null = null;
    const releasePull: { fn?: () => void } = {};

    const pipeline = space.compose('test:metering-dispose', {
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRecordMeteringStage('openaiChatCompletions', {
          operation: 'chat',
          usage: {
            createStreamAccumulator: ctx => ({
              observe: () => {},
              finish: status => {
                finishStatus = status;
                return status.completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
              },
            }),
          },
        }),
        space.stage.terminal({
          name: 'test:stalled-stream',
          response: { response: required },
          execute: async (_req, scope) => {
            const stream = createStream(scope, producer => (async function* () {
              yield ok({
                id: 'c1',
                object: 'chat.completion.chunk' as const,
                created: 0,
                model: 'gpt-test',
                choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
              });
              await new Promise<void>(resolve => {
                releasePull.fn = resolve;
                producer.disposeSignal.addEventListener('abort', () => resolve(), { once: true });
              });
            })());
            return { response: upstreamOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(compile(pipeline), { upstream, model, payload: { messages: [] } }, env.services);
    const res = await call;
    expect(res.response.ok).toBe(true);
    if (!res.response.ok || !isStream(res.response.value.value)) throw new Error('expected stream');

    const reader = host.open(res.response.value.value);
    const first = await reader.next();
    expect(first.done).toBe(false);

    // Start a second pull that blocks on upstream, then discard WITHOUT aborting host signal.
    const inFlight = reader.next();
    reader.discard();
    releasePull.fn?.();
    await inFlight.catch(() => {});

    host.cancel(call);
    host.close();
    await Promise.allSettled(bg);

    expect(finishStatus).toEqual({ completedNormally: false, aborted: false, panicked: false });
    expect(await env.repo.usage.listAll()).toHaveLength(0);
    const perfRows = await env.repo.performance.listAll();
    expect(perfRows).toHaveLength(1);
    expect(perfRows[0]!.errorsNoOutput).toBe(1);
    expect(perfRows[0]!.neutral).toBe(0);

    // Unopened discard must settle dump metadata cleanly without hanging.
    const dumpTasks: Promise<unknown>[] = [];
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [], bodyByteLength: 2, streamError: null },
      new Uint8Array([123, 125]),
      Date.now(),
      p => { dumpTasks.push(p); },
      true,
      undefined,
      { repo: env.repo, dumpStore: env.bindings.dumpStore, dumpBroker: env.bindings.dumpBroker },
    );
    const envWithDump = createTestPipelineEnv({ repo: env.repo, dump });
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { dumpTasks.push(p); } });
    const call2 = host2.run(compile(pipeline), { upstream, model, payload: { messages: [] } }, envWithDump.services);
    const res2 = await call2;
    if (res2.response.ok && isStream(res2.response.value.value)) {
      host2.discard(res2.response.value.value);
    }
    host2.cancel(call2);
    host2.close();
    await dump.writeCaptured({
      status: 204,
      headers: [],
      rawCaptured: true,
      bytes: new Uint8Array(0),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.allSettled(dumpTasks);
  });

  it('applies the abort-first three-state rule on streaming completions', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.openaiChatCompletions;
    const upstream = makeTestUpstreamSnapshot();
    const model = makeTestUpstreamModel();

    const makePipeline = (mode: 'aborted-err' | 'done-then-aborted' | 'inband-error') => space.compose(`test:metering-${mode}`, {
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRecordMeteringStage('openaiChatCompletions', {
          operation: 'chat',
          isInBandError: event => 'error' in event,
          usage: {
            createStreamAccumulator: ctx => ({
              observe: () => {},
              finish: ({ completedNormally }) => (completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : []),
            }),
          },
        }),
        space.stage.terminal({
          name: `test:${mode}`,
          response: { response: required },
          execute: async (_req, scope) => {
            const stream = createStream(scope, () => (async function* () {
              if (mode === 'aborted-err') {
                yield err({ kind: 'aborted' as const });
                return;
              }
              if (mode === 'inband-error') {
                yield ok({ error: { message: 'boom' }, id: 'e', object: 'chat.completion.chunk' as const, created: 0, model: 'm', choices: [] });
                return;
              }
              yield ok({ id: 'ok', object: 'chat.completion.chunk' as const, created: 0, model: 'm', choices: [] });
            })());
            return { response: upstreamOk({ status: 200, headers: [] }, stream) };
          },
        }),
      ],
    });

    const runCase = async (
      mode: 'aborted-err' | 'done-then-aborted' | 'inband-error',
      abortTiming: 'never' | 'before-read' | 'after-done',
    ) => {
      const repo = env.repo;
      await repo.performance.deleteAll();
      await repo.usage.deleteAll();
      const bg: Promise<unknown>[] = [];
      const controller = new AbortController();
      const host = createHostScope({ signal: controller.signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compile(makePipeline(mode)), { upstream, model, payload: { messages: [] } }, env.services);
      const res = await call;
      if (abortTiming === 'before-read') controller.abort();
      if (res.response.ok && isStream(res.response.value.value)) {
        for await (const _item of host.open(res.response.value.value)) {
          // drain
        }
      }
      if (abortTiming === 'after-done') controller.abort();
      host.cancel(call);
      host.close();
      await Promise.allSettled(bg);
      return {
        perf: await repo.performance.listAll(),
        usage: await repo.usage.listAll(),
      };
    };

    const abortedRes = await runCase('aborted-err', 'before-read');
    expect(abortedRes.perf).toHaveLength(0);

    const doneRes = await runCase('done-then-aborted', 'after-done');
    expect(doneRes.perf).toHaveLength(1);
    expect(doneRes.perf[0]!.neutral).toBe(1);
    expect(doneRes.perf[0]!.errorsNoOutput).toBe(0);
    expect(doneRes.usage).toHaveLength(1);
    expect(doneRes.usage[0]!.requests).toBe(1);
    expect(doneRes.usage[0]!.metrics).toEqual([]);

    const inBandRes = await runCase('inband-error', 'never');
    expect(inBandRes.perf).toHaveLength(1);
    expect(inBandRes.perf[0]!.errorsNoOutput).toBe(1);
  });

  it('propagates foldsExclusiveCacheTokens RangeError loudly from scalar metering', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.openaiEmbeddings;
    const pipeline = space.compose('test:metering-scalar', {
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRecordMeteringStage('openaiEmbeddings', {
          operation: 'embeddings',
          usage: {
            extractFromResult: () => {
              foldsExclusiveCacheTokens(
                true,
                { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheRead: 40, cacheWrite: 0 },
                'test-upstream/test-model',
              );
              return [];
            },
          },
        }),
        space.stage.terminal({
          name: 'test:scalar',
          response: { response: required },
          execute: async () => ({
            response: upstreamOk({ status: 200, headers: [] }, { data: [] }),
          }),
        }),
      ],
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compile(pipeline), {
      upstream: makeTestUpstreamSnapshot(),
      model: makeTestUpstreamModel({ kind: 'embedding', endpoints: { openaiEmbeddings: {} } }),
      payload: { input: 'hi' },
    }, env.services);
    await expect(call).rejects.toThrow(RangeError);
    host.cancel(call);
    host.close();
  });
});
