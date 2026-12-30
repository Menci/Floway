import { describe, expect, it, vi } from 'vitest';

import { protocolError } from '../../../../src/pipelines/common/lib/errors.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../../../src/pipelines/common/lib/metering.ts';
import { gatewaySpace } from '../../../../src/pipelines/common/space.ts';
import { createRecordMeteringStage } from '../../../../src/pipelines/common/stages/record-metering.ts';
import { foldsExclusiveCacheTokens } from '../../../../src/shared/metering/usage.ts';
import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestUpstreamModel,
  makeTestUpstreamSnapshot,
} from '../test-fixtures.ts';
import { DumpAccumulator } from '@floway-dev/gateway-dump';
import { readFiniteJsonNumber } from '@floway-dev/json-shared';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineTerminal,
  err,
  isStream,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import { openaiErrorBody, sseFrame } from '@floway-dev/protocols/common';
import {
  abortedError,
  operationOk,
  protocolOpSpaces,
  rawError,
  transportError,
  type OperationResponse,
  type OperationStreamError,
  type ProtocolStreamEvent,
} from '@floway-dev/upstream';

describe('target metering stage', () => {
  it.each(['scalar', 'scalar-error', 'stream', 'panic'] as const)('preserves %s metering and the primary error when quota settlement fails', async mode => {
    const { repo, bindings } = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/audio/transcriptions', headers: [] },
      Date.now(),
      { repo, dumpStore: bindings.dumpStore, dumpBroker: bindings.dumpBroker },
    );
    const ttft = vi.spyOn(dump, 'setTtftMs');
    const failure = new Error('quota storage unavailable');
    const panic = new Error('upstream stream panic');
    const settle = vi.spyOn(repo.userQuotas, 'list').mockRejectedValue(failure);
    const pipeline = compose({
      name: 'test:quota-settlement',
      spaces: [gatewaySpace, protocolOpSpaces.openaiAudioTranscriptions],
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRecordMeteringStage('openaiAudioTranscriptions', {
          operation: 'audio_transcription',
          usage: {
            extractFromResult: (_, { identity }) => [requestOnlyUsageEntry(identity)],
            extractFromError: (_, { identity }) => [requestOnlyUsageEntry(identity)],
            createStreamAccumulator: ({ identity }) => ({
              observe: () => {},
              finish: () => [requestOnlyUsageEntry(identity)],
            }),
          },
        }),
        defineTerminal({
          name: 'test:quota-upstream',
          response: { response: required<OperationResponse<'openaiAudioTranscriptions'>['response']>() },
          execute: async (_req, scope) => {
            if (mode === 'scalar-error') return { response: transportError(new Error('connection closed')) };
            const head = { status: 200, headers: [] };
            if (mode === 'scalar') return { response: operationOk(head, { kind: 'json' as const, value: { text: 'hello' } }) };
            const stream = createStream(scope, () => (async function* () {
              const event = { type: 'transcript.text.delta', delta: 'hello' };
              yield ok({ event, frame: sseFrame(JSON.stringify(event)) });
              if (mode === 'panic') throw panic;
            })());
            return { response: operationOk(head, stream) };
          },
        }),
      ],
    });
    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const call = host.run(compile(pipeline), {
      upstream: makeTestUpstreamSnapshot(),
      model: makeTestUpstreamModel({ kind: 'transcription', endpoints: { openaiAudioTranscriptions: {} } }),
      payload: { entries: [] },
    }, createTestPipelineEnv({ repo, dump }).services);
    try {
      if (mode === 'scalar' || mode === 'scalar-error') await expect(call).rejects.toBe(failure);
      else {
        const { response } = await call;
        if (!response.ok || !isStream(response.value.body)) throw new Error('expected stream');
        const reader = host.open(response.value.body);
        expect((await reader.next()).done).toBe(false);
        await expect(reader.next()).rejects.toBe(mode === 'panic' ? panic : failure);
      }
      await Promise.all(bg);
      expect(log).toHaveBeenCalledWith('Floway: failed to settle user quota', failure);
    } finally {
      host.cancel(call);
      host.close();
      log.mockRestore();
    }
    expect(settle).toHaveBeenCalledTimes(1);
    expect(await repo.performance.listAll()).toMatchObject(mode === 'panic' ? [] : [
      mode === 'scalar-error' ? { errorsNoOutput: 1 } : { neutral: 1 },
    ]);
    expect(ttft).toHaveBeenCalledWith(null);
  });

  it('computes streaming usage, reads TTFT from res["outbound.dialStartedAt"], consumes dialStartedAt, and feeds dump', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv();
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [] },
      Date.now(),
      { repo: baseEnv.repo, dumpStore: baseEnv.bindings.dumpStore, dumpBroker: baseEnv.bindings.dumpBroker },
    );
    const env = createTestPipelineEnv({
      repo: baseEnv.repo,
      dump,
    });

    const pipeline = compose({
      name: 'test:metering-stream',
      spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
      request: { upstream: required, model: required, payload: required },
      response: {
        response: required,
      },
      stages: [
        createRecordMeteringStage('openaiChatCompletions', {
          operation: 'chat',
          isFirstOutputToken: event =>
            'choices' in event && event.choices.some(c => typeof c.delta.content === 'string' && c.delta.content.length > 0),
          usage: {
            createStreamAccumulator: ctx => {
              expect(ctx.head).toEqual({ status: 200, headers: [['x-upstream-head', 'ok']] });
              let input = 0;
              let output = 0;
              let sawUsage = false;
              return {
                observe: event => {
                  if ('usage' in event && event.usage !== undefined && event.usage !== null) {
                    sawUsage = true;
                    input = readFiniteJsonNumber(event.usage.prompt_tokens) ?? 0;
                    output = readFiniteJsonNumber(event.usage.completion_tokens) ?? 0;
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
        defineTerminal({
          name: 'test:mock-upstream',
          response: {
            response: required<OperationResponse<'openaiChatCompletions'>['response']>(),
            'outbound.dialStartedAt': required<number>(),
          },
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
              response: operationOk({ status: 200, headers: [['x-upstream-head', 'ok']] }, stream),
              'outbound.dialStartedAt': dialStartedAt,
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

    expect('outbound.dialStartedAt' in res).toBe(false);
    expect(res.response.ok).toBe(true);
    if (res.response.ok) {
      expect(res.response.value.head).toEqual({ status: 200, headers: [['x-upstream-head', 'ok']] });
      if (isStream(res.response.value.body)) {
        for await (const _item of host.open(res.response.value.body)) {
          // drain to native done
        }
      }
    }
    host.cancel(call);
    host.close();

    await dump.writeCaptured({
      status: 200,
      headers: [['content-type', 'text/event-stream']],
      rawCaptured: true,
      streamed: true,
      bytes: new Uint8Array(),
      payloadBytes: 0,
      streamError: null,
    });
    await Promise.all(bg);

    const usageRows = await env.repo.usage.listAll();
    expect(usageRows).toHaveLength(1);
    expect(usageRows[0]!.requests).toBe(1);
    expect(usageRows[0]!.model).toBe('gpt-test');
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

  it('records all non-aborted upstream attempt errors in perf, excludes aborted errors, and preserves post-2xx extractFromError billing', async () => {
    const env = createTestPipelineEnv();
    const upstream = makeTestUpstreamSnapshot({ id: 'up_audio' });
    const model = makeTestUpstreamModel({ id: 'whisper-1', kind: 'transcription', endpoints: { openaiAudioTranscriptions: {} } });

    const runAudioError = async (mode: 'pre-dial' | 'dialed-http' | 'aborted' | 'transport-pre' | 'transport-post-2xx') => {
      await env.repo.performance.deleteAll();
      await env.repo.usage.deleteAll();
      const bg: Promise<unknown>[] = [];
      const pipeline = compose({
        name: `test:audio-${mode}`,
        spaces: [gatewaySpace, protocolOpSpaces.openaiAudioTranscriptions],
        request: { upstream: required, model: required, payload: required },
        response: {
          response: required,
        },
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
          defineTerminal({
            name: `test:${mode}`,
            response: {
              response: required<OperationResponse<'openaiAudioTranscriptions'>['response']>(),
              'outbound.dialStartedAt': optional<number>(),
            },
            execute: async () => {
              if (mode === 'pre-dial') {
                return {
                  response: protocolError(400, openaiErrorBody('incompatible', 'invalid_request_error')),
                };
              }
              if (mode === 'dialed-http') {
                return {
                  'outbound.dialStartedAt': performance.now(),
                  response: rawError(
                    { status: 503, headers: [] },
                    { kind: 'json', value: { error: { message: 'busy' } } },
                  ),
                };
              }
              if (mode === 'aborted') {
                return {
                  'outbound.dialStartedAt': performance.now(),
                  response: abortedError(),
                };
              }
              if (mode === 'transport-pre') {
                const dialErr = new Error('dial refused');
                return {
                  'outbound.dialStartedAt': performance.now(),
                  response: transportError(dialErr),
                };
              }
              return {
                'outbound.dialStartedAt': performance.now(),
                response: transportError(
                  new Error('mid-body reset'),
                  {
                    status: 200,
                    headers: [['content-type', 'application/json']],
                  },
                ),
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

    const preDial = await runAudioError('pre-dial');
    expect(preDial.perf).toHaveLength(1);
    expect(preDial.perf[0]!.errorsNoOutput).toBe(1);
    expect(preDial.usage).toHaveLength(0);

    const dialedHttp = await runAudioError('dialed-http');
    expect(dialedHttp.perf).toHaveLength(1);
    expect(dialedHttp.perf[0]!.errorsNoOutput).toBe(1);
    expect(dialedHttp.usage).toHaveLength(0);

    const abortedErr = await runAudioError('aborted');
    expect(abortedErr.perf).toHaveLength(0);
    expect(abortedErr.usage).toHaveLength(0);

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

  it('does not mark a mid-pull cancelled stream as completedNormally or succeeded, and resolves unopened dump metadata', async () => {
    const env = createTestPipelineEnv();
    const upstream = makeTestUpstreamSnapshot({ id: 'up_dispose' });
    const model = makeTestUpstreamModel();

    let finishStatus: { completedNormally: boolean; aborted: boolean; panicked: boolean } | null = null;

    const pipeline = compose({
      name: 'test:metering-dispose',
      spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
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
        defineTerminal({
          name: 'test:stalled-stream',
          response: {
            response: required<OperationResponse<'openaiChatCompletions'>['response']>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<
              Result<ProtocolStreamEvent<'openaiChatCompletions'>, OperationStreamError>,
              typeof scope
            >(scope, producer => (async function* () {
              if (producer.signal.aborted) {
                yield err({ kind: 'aborted' as const });
                return;
              }
              yield ok({
                id: 'c1',
                object: 'chat.completion.chunk' as const,
                created: 0,
                model: 'gpt-test',
                choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }],
              });
              await new Promise<void>(resolve => {
                if (producer.signal.aborted) {
                  resolve();
                  return;
                }
                producer.signal.addEventListener('abort', () => resolve(), { once: true });
              });
              if (producer.signal.aborted) {
                yield err({ kind: 'aborted' as const });
              }
            })());
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
          },
        }),
      ],
    });

    const bg: Promise<unknown>[] = [];
    const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
    const call = host.run(compile(pipeline), { upstream, model, payload: { messages: [] } }, env.services);
    const res = await call;
    expect(res.response.ok).toBe(true);
    if (!res.response.ok || !isStream(res.response.value.body)) throw new Error('expected stream');

    const reader = host.open(res.response.value.body);
    const first = await reader.next();
    expect(first.done).toBe(false);

    // Start a second pull that blocks on upstream, then cancel the call before discarding the reader.
    const inFlight = reader.next();
    host.cancel(call);
    reader.discard();
    await inFlight.catch(() => {});

    host.close();
    await Promise.allSettled(bg);

    expect(finishStatus).toEqual({ completedNormally: false, aborted: true, panicked: false });
    expect(await env.repo.usage.listAll()).toHaveLength(0);
    expect(await env.repo.performance.listAll()).toHaveLength(0);

    // Cancelling an unopened stream must settle dump metadata cleanly without hanging.
    const dumpTasks: Promise<unknown>[] = [];
    const dump = new DumpAccumulator(
      makeTestApiKey({ dumpRetentionSeconds: 3600 }),
      { method: 'POST', path: '/v1/chat/completions', headers: [] },
      Date.now(),
      { repo: env.repo, dumpStore: env.bindings.dumpStore, dumpBroker: env.bindings.dumpBroker },
    );
    const envWithDump = createTestPipelineEnv({ repo: env.repo, dump });
    const host2 = createHostScope({ signal: new AbortController().signal, waitUntil: p => { dumpTasks.push(p); } });
    const call2 = host2.run(compile(pipeline), { upstream, model, payload: { messages: [] } }, envWithDump.services);
    const res2 = await call2;
    expect(res2.response.ok && isStream(res2.response.value.body)).toBe(true);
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
    const upstream = makeTestUpstreamSnapshot();
    const model = makeTestUpstreamModel();

    const makePipeline = (mode: 'aborted-err' | 'done-then-aborted' | 'inband-error') => compose({
      name: `test:metering-${mode}`,
      spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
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
        defineTerminal({
          name: `test:${mode}`,
          response: {
            response: required<OperationResponse<'openaiChatCompletions'>['response']>(),
          },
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
            return {
              response: operationOk({ status: 200, headers: [] }, stream),
            };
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
      if (res.response.ok && isStream(res.response.value.body)) {
        for await (const _item of host.open(res.response.value.body)) {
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

  it('settles non-abort mid-stream errors synchronously before yielding so immediate cancel/discard still records error perf', async () => {
    const env = createTestPipelineEnv();
    const upstream = makeTestUpstreamSnapshot({ id: 'up_err_settle' });
    const model = makeTestUpstreamModel();

    const runMidStreamError = async (withOutput: boolean) => {
      await env.repo.performance.deleteAll();
      await env.repo.usage.deleteAll();
      let finishStatus: { completedNormally: boolean; aborted: boolean; panicked: boolean } | null = null;

      const pipeline = compose({
        name: `test:metering-settle-before-yield-${withOutput ? 'with-output' : 'no-output'}`,
        spaces: [gatewaySpace, protocolOpSpaces.openaiChatCompletions],
        request: { upstream: required, model: required, payload: required },
        response: { response: required },
        stages: [
          createRecordMeteringStage('openaiChatCompletions', {
            operation: 'chat',
            isFirstOutputToken: event =>
              'choices' in event && event.choices.some(c => typeof c.delta.content === 'string' && c.delta.content.length > 0),
            usage: {
              createStreamAccumulator: ctx => {
                let sawOutput = false;
                return {
                  observe: event => {
                    if ('choices' in event && event.choices.some(c => typeof c.delta.content === 'string' && c.delta.content.length > 0)) {
                      sawOutput = true;
                    }
                  },
                  finish: status => {
                    finishStatus = status;
                    return sawOutput ? [usageEntryFromTokenUsage(ctx.identity, { input: 8, output: 4 })] : [];
                  },
                };
              },
            },
          }),
          defineTerminal({
            name: 'test:err-stream',
            response: {
              response: required<OperationResponse<'openaiChatCompletions'>['response']>(),
              'outbound.dialStartedAt': optional<number>(),
            },
            execute: async (_req, scope) => {
              const stream = createStream<
                Result<ProtocolStreamEvent<'openaiChatCompletions'>, OperationStreamError>,
                typeof scope
              >(scope, () => (async function* () {
                if (withOutput) {
                  yield ok({
                    id: 'c1',
                    object: 'chat.completion.chunk' as const,
                    created: 0,
                    model: 'gpt-test',
                    choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
                  });
                }
                yield err({
                  kind: 'transport' as const,
                  error: { kind: 'transport' as const, error: new Error('upstream reset') },
                });
              })());
              return {
                response: operationOk({ status: 200, headers: [] }, stream),
                'outbound.dialStartedAt': performance.now() - 25,
              };
            },
          }),
        ],
      });

      const bg: Promise<unknown>[] = [];
      const host = createHostScope({ signal: new AbortController().signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compile(pipeline), { upstream, model, payload: { messages: [] } }, env.services);
      const res = await call;
      expect(res.response.ok).toBe(true);
      if (!res.response.ok || !isStream(res.response.value.body)) throw new Error('expected stream');

      const reader = host.open(res.response.value.body);
      if (withOutput) {
        const first = await reader.next();
        expect(first.done).toBe(false);
        expect(!first.done && first.value.ok).toBe(true);
      }

      const terminal = await reader.next();
      expect(terminal.done).toBe(false);
      expect(!terminal.done && !terminal.value.ok).toBe(true);

      // Immediately cancel and discard on observing terminal Err without any post-error drain loop.
      host.cancel(call);
      reader.discard();
      host.close();
      await Promise.allSettled(bg);

      return {
        finishStatus,
        perf: await env.repo.performance.listAll(),
        usage: await env.repo.usage.listAll(),
      };
    };

    const noOutput = await runMidStreamError(false);
    expect(noOutput.finishStatus).toEqual({ completedNormally: false, aborted: false, panicked: false });
    expect(noOutput.perf).toHaveLength(1);
    expect(noOutput.perf[0]!.errorsNoOutput).toBe(1);
    expect(noOutput.perf[0]!.errorsWithOutput).toBe(0);
    expect(noOutput.usage).toHaveLength(0);

    const withOutput = await runMidStreamError(true);
    expect(withOutput.finishStatus).toEqual({ completedNormally: false, aborted: false, panicked: false });
    expect(withOutput.perf).toHaveLength(1);
    expect(withOutput.perf[0]!.errorsNoOutput).toBe(0);
    expect(withOutput.perf[0]!.errorsWithOutput).toBe(1);
    expect(withOutput.perf[0]!.tpotSamples).toBe(1);
    expect(withOutput.usage).toHaveLength(1);
    expect(withOutput.usage[0]!.metrics).toContainEqual(expect.objectContaining({ metric: 'output_tokens', quantity: '4' }));
  });

  it('propagates foldsExclusiveCacheTokens RangeError loudly from scalar metering', async () => {
    const env = createTestPipelineEnv();
    const pipeline = compose({
      name: 'test:metering-scalar',
      spaces: [gatewaySpace, protocolOpSpaces.openaiEmbeddings],
      request: { upstream: required, model: required, payload: required },
      response: { response: required },
      stages: [
        createRecordMeteringStage('openaiEmbeddings', {
          operation: 'embeddings',
          usage: {
            extractFromResult: (_result, ctx) => {
              expect(ctx.head).toEqual({ status: 200, headers: [] });
              foldsExclusiveCacheTokens(
                true,
                { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheRead: 40, cacheWrite: 0 },
                'test-upstream/test-model',
              );
              return [];
            },
          },
        }),
        defineTerminal({
          name: 'test:scalar',
          response: {
            response: required<OperationResponse<'openaiEmbeddings'>['response']>(),
          },
          execute: async () => ({
            response: operationOk({ status: 200, headers: [] }, { data: [] }),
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
