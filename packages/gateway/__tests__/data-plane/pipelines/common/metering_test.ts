import { describe, expect, it } from 'vitest';

import {
  createTestPipelineEnv,
  makeTestApiKey,
  makeTestCandidate,
} from './test-fixtures.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../../../src/data-plane/pipelines/common/metering.ts';
import { gatewayCoreSpaces } from '../../../../src/data-plane/pipelines/common/space.ts';
import { createRecordMeteringStage } from '../../../../src/data-plane/pipelines/common/stages/record-metering.ts';
import { foldsExclusiveCacheTokens } from '../../../../src/data-plane/shared/telemetry/usage.ts';
import { DumpAccumulator } from '../../../../src/dump/accumulator.ts';
import {
  compile,
  createHostScope,
  createStream,
  err,
  isStream,
  ok,
  required,
} from '@floway-dev/pipeline';
import { jsonProtocolError } from '@floway-dev/upstream';

describe('egress metering stage', () => {
  it('computes streaming usage, stamps TTFT/TPOT, feeds dump, and keeps usage out of egress exit', async () => {
    const bg: Promise<unknown>[] = [];
    const baseEnv = createTestPipelineEnv({
      runDirectFetch: async () => new Response('ok'),
    });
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
      runDirectFetch: async () => new Response('ok'),
    });

    const space = gatewayCoreSpaces.openaiChatCompletions;
    const pipeline = space.compose('test:metering-stream', {
      request: { candidate: required, payload: required },
      response: { 'http.head': required, response: required },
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
          request: { candidate: required },
          response: { 'http.head': required, response: required },
          execute: async (req, scope) => {
            // Trigger capture fetch so inference dial hook stamps upstreamCallStartedAt.
            await (await scope.services.fetcher(req.candidate.upstream, { capture: true })('https://upstream.test/chat', { method: 'POST' })).text();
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
              'http.head': { status: 200, headers: [] },
              response: ok(stream),
            };
          },
        }),
      ],
    });

    const host = createHostScope({
      signal: new AbortController().signal,
      waitUntil: p => { bg.push(p); },
    });
    const candidate = makeTestCandidate({ upstream: { id: 'up_1', proxyFallbackList: [{ id: 'direct_fetch' }] } });
    const call = host.run(compile(pipeline), {
      candidate,
      payload: { model: 'gpt-test', messages: [] },
    }, env.services);
    const res = await call;

    expect('usage' in res).toBe(false);
    expect(res.response.ok).toBe(true);
    if (res.response.ok && isStream(res.response.value)) {
      for await (const _item of host.open(res.response.value)) {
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
    expect(baseEnv.dumpStubs.stored[0]!.record.meta.ttftMs).toBeTypeOf('number');
  });

  it('applies the abort-first three-state rule and excludes local errors from performance recording', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.openaiChatCompletions;
    const candidate = makeTestCandidate();

    const makePipeline = (mode: 'local-error' | 'aborted-err' | 'done-then-aborted' | 'inband-error') => space.compose(`test:metering-${mode}`, {
      request: { candidate: required, payload: required },
      response: { 'http.head': required, response: required },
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
          response: { 'http.head': required, response: required },
          execute: async (_req, scope) => {
            if (mode === 'local-error') {
              return { 'http.head': null, response: err(jsonProtocolError(400, {}, 'local')) };
            }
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
            return { 'http.head': { status: 200, headers: [] }, response: ok(stream) };
          },
        }),
      ],
    });

    const runCase = async (
      mode: 'local-error' | 'aborted-err' | 'done-then-aborted' | 'inband-error',
      abortTiming: 'never' | 'before-read' | 'after-done',
    ) => {
      const repo = env.repo;
      await repo.performance.deleteAll();
      await repo.usage.deleteAll();
      const bg: Promise<unknown>[] = [];
      const controller = new AbortController();
      const host = createHostScope({ signal: controller.signal, waitUntil: p => { bg.push(p); } });
      const call = host.run(compile(makePipeline(mode)), { candidate, payload: { model: 'm', messages: [] } }, env.services);
      const res = await call;
      if (abortTiming === 'before-read') controller.abort();
      if (res.response.ok && isStream(res.response.value)) {
        for await (const _item of host.open(res.response.value)) {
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

    // 1. Local error: excluded from perf AND excluded from usage.
    const localRes = await runCase('local-error', 'never');
    expect(localRes.perf).toHaveLength(0);
    expect(localRes.usage).toHaveLength(0);

    // 2. Non-success while aborted: excluded from perf.
    const abortedRes = await runCase('aborted-err', 'before-read');
    expect(abortedRes.perf).toHaveLength(0);

    // 3. Reached native done, then aborted afterward: STILL recorded as success (neutral) + tokenless billable usage!
    const doneRes = await runCase('done-then-aborted', 'after-done');
    expect(doneRes.perf).toHaveLength(1);
    expect(doneRes.perf[0]!.neutral).toBe(1);
    expect(doneRes.perf[0]!.errorsNoOutput).toBe(0);
    expect(doneRes.usage).toHaveLength(1);
    expect(doneRes.usage[0]!.requests).toBe(1);
    expect(doneRes.usage[0]!.metrics).toEqual([]);

    // 4. In-band wire error event without abort: recorded as performance error!
    const inBandRes = await runCase('inband-error', 'never');
    expect(inBandRes.perf).toHaveLength(1);
    expect(inBandRes.perf[0]!.errorsNoOutput).toBe(1);
  });

  it('propagates foldsExclusiveCacheTokens RangeError loudly from scalar metering', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.openaiEmbeddings;
    const pipeline = space.compose('test:metering-scalar', {
      request: { candidate: required, payload: required },
      response: { 'http.head': required, response: required },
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
          response: { 'http.head': required, response: required },
          execute: async () => ({
            'http.head': { status: 200, headers: [] },
            response: ok({ data: [] }),
          }),
        }),
      ],
    });

    const host = createHostScope({ signal: new AbortController().signal, waitUntil: () => {} });
    const call = host.run(compile(pipeline), {
      candidate: makeTestCandidate(),
      payload: { model: 'm', input: 'hi' },
    }, env.services);
    await expect(call).rejects.toThrow(RangeError);
    host.cancel(call);
    host.close();
  });
});
