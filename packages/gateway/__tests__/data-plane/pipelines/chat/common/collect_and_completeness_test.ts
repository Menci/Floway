import { describe, expect, it } from 'vitest';

import { createEnforceStreamCompletenessStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/enforce-stream-completeness.ts';
import {
  GATEWAY_CORE_RESPONSE,
  gatewaySpace,
  renderOperationErrorResponse,
  type GatewayRequest,
  type GatewayServices,
  type RenderedHttpError,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { collectStream } from '../../../../../src/data-plane/pipelines/common/stages/encode-http.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import {
  compile,
  compose,
  createHostScope,
  createStream,
  defineSpace,
  defineStep,
  defineTerminal,
  err,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesResult, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import { runStepStageContract } from '@floway-dev/test-utils';
import {
  operationOk,
  protocolOpSpaces,
  type OperationResponse,
  type OperationStreamError,
  type ProtocolOpMap,
} from '@floway-dev/upstream';

describe('chat/common/collect & chat/common/stream-completeness', () => {
  it('collects stream incrementally via push/finish, discards tail on stream Err, and propagates live stream panics', async () => {
    const env = createTestPipelineEnv();
    const collectSpace = defineSpace<
      GatewayRequest & ProtocolOpMap['anthropicMessages']['request'],
      OperationResponse<'anthropicMessages'> & {
        collected: Result<AnthropicMessagesResult, RenderedHttpError>;
      },
      GatewayServices
    >();
    let drainedRemainder = false;
    let discardedAfterErr = false;

    const collectStage = defineStep({
      name: 'test:collect',
      response: {
        needs: {
          response: required<OperationResponse<'anthropicMessages'>['response']>(),
        },
        consumes: ['response'],
        provides: {
          collected: required<Result<AnthropicMessagesResult, RenderedHttpError>>(),
        },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { response, ...rest } = res;
        if (!response.ok) {
          return {
            ...rest,
            collected: err(renderOperationErrorResponse(response.error, {
              wrapNonJson: (text, status) => openaiErrorBody(text || String(status), 'api_error'),
            })),
          };
        }
        let text = '';
        let stopped = false;
        const collected = await collectStream<AnthropicMessagesStreamEventEx, AnthropicMessagesResult>(
          scope,
          response.value.body,
          {
            push: event => {
              if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                text += event.delta.text;
              }
              if (event.type === 'message_stop') {
                stopped = true;
              }
            },
            finish: () => {
              if (stopped) {
                return ok({
                  id: 'msg_1',
                  type: 'message',
                  role: 'assistant',
                  model: 'claude',
                  content: [{ type: 'text', text }],
                  stop_reason: 'end_turn',
                  stop_sequence: null,
                  usage: { input_tokens: 1, output_tokens: 1 },
                } as AnthropicMessagesResult);
              }
              return err({
                head: { status: 502, headers: [] },
                body: { kind: 'json', value: openaiErrorBody('incomplete', 'api_error') },
              });
            },
          },
          (streamErr): RenderedHttpError => ({
            head: { status: 502, headers: [] },
            body: { kind: 'json', value: openaiErrorBody(streamErr.kind, 'api_error') },
          }),
        );
        return { ...rest, collected };
      },
    });

    const completed = await runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { collected: required },
      childRequestSpec: {},
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          try {
            yield ok({ type: 'content_block_delta' as const, index: 0, delta: { type: 'text_delta' as const, text: 'hello' } });
            yield ok({ type: 'message_stop' as const });
            yield ok({ type: 'ping' as const });
          } finally {
            drainedRemainder = true;
          }
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
    });

    expect(completed.response.collected.ok).toBe(true);
    if (completed.response.collected.ok) {
      expect(completed.response.collected.value.content).toEqual([{ type: 'text', text: 'hello' }]);
    }
    expect(drainedRemainder).toBe(true);

    const incompleteFinish = await runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { collected: required },
      childRequestSpec: {},
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
    });
    expect(incompleteFinish.response.collected).toEqual(err({
      head: { status: 502, headers: [] },
      body: { kind: 'json', value: openaiErrorBody('incomplete', 'api_error') },
    }));

    const streamErrResult = await runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { collected: required },
      childRequestSpec: {},
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          try {
            yield ok({ type: 'ping' as const });
            yield err({ kind: 'incomplete', message: 'truncated' });
          } finally {
            discardedAfterErr = true;
          }
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
    });
    expect(streamErrResult.response.collected).toEqual(err({
      head: { status: 502, headers: [] },
      body: { kind: 'json', value: openaiErrorBody('incomplete', 'api_error') },
    }));
    expect(discardedAfterErr).toBe(true);

    // Live stream panic propagates as a stage panic.
    await expect(runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { collected: required },
      childRequestSpec: {},
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
          throw new Error('live stream boom');
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
    })).rejects.toThrow('live stream boom');
  });

  it('stream-completeness emits Err(incomplete) on truncated EOF, Err(aborted) when aborted, and does not synthesize Err(incomplete) when cancelled early', async () => {
    const env = createTestPipelineEnv();
    const space = defineSpace<
      Record<never, never>,
      OperationResponse<'anthropicMessages'>,
      GatewayServices
    >();
    const completeness = createEnforceStreamCompletenessStage('anthropicMessages', {
      missingTerminalMessage: 'Missing message_stop',
      createTracker: () => {
        let done = false;
        return {
          observe: event => {
            if (event.type === 'message_stop' || event.type === 'error') done = true;
          },
          isComplete: () => done,
        };
      },
    });

    // 1. Truncated stream (not aborted) -> Err({ kind: 'incomplete' }) while preserving response head.
    const truncatedItems: unknown[] = [];
    let observedStatus: number | undefined;
    let observedHeaders: HttpHeaders | undefined;
    await runStepStageContract({
      space,
      stage: completeness,
      requestSpec: {},
      responseSpec: GATEWAY_CORE_RESPONSE,
      childRequestSpec: {},
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
        })());
        return {
          response: operationOk({ status: 200, headers: [['x-upstream', 'ok']] }, stream),
        };
      },
      onResponse: async (res, host) => {
        if (res.response.ok) {
          observedStatus = res.response.value.head.status;
          observedHeaders = res.response.value.head.headers;
          for await (const item of host.open(res.response.value.body)) truncatedItems.push(item);
        }
      },
    });
    expect(observedStatus).toBe(200);
    expect(observedHeaders).toEqual([['x-upstream', 'ok']]);
    expect(truncatedItems).toEqual([
      { ok: true, value: { type: 'ping' } },
      { ok: false, error: { kind: 'incomplete', message: 'Missing message_stop' } },
    ]);

    // 2. Truncated stream while aborted -> Err({ kind: 'aborted' }).
    const controller = new AbortController();
    const abortedItems: unknown[] = [];
    await runStepStageContract({
      space,
      stage: completeness,
      requestSpec: {},
      responseSpec: { response: required },
      childRequestSpec: {},
      childResponseSpec: { response: required },
      request: {},
      services: env.services,
      signal: controller.signal,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
          controller.abort('client-gone');
        })());
        return {
          response: operationOk({ status: 200, headers: [] }, stream),
        };
      },
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value.body)) abortedItems.push(item);
        }
      },
    });
    expect(abortedItems).toEqual([
      { ok: true, value: { type: 'ping' } },
      { ok: false, error: { kind: 'aborted', reason: 'client-gone' } },
    ]);

    // 3. Early cancellation (host.cancel(call) before reader.discard()) mid-stream must NOT synthesize Err(incomplete).
    const cancelCompleteness = createEnforceStreamCompletenessStage('anthropicMessages', {
      missingTerminalMessage: 'Missing message_stop',
      createTracker: () => ({
        observe: () => {},
        isComplete: () => false,
      }),
    });
    let markSecondPullStarted!: () => void;
    const secondPullStarted = new Promise<void>(resolve => { markSecondPullStarted = resolve; });
    const cancelledItems: Result<AnthropicMessagesStreamEventEx, OperationStreamError>[] = [];
    const cancelPipeline = compose({
      name: 'test:enforce-completeness-early-cancel',
      spaces: [gatewaySpace, protocolOpSpaces.anthropicMessages],
      request: {},
      response: { response: required },
      stages: [
        cancelCompleteness,
        defineTerminal({
          name: 'test:enforce-completeness-upstream',
          response: {
            response: required<OperationResponse<'anthropicMessages'>['response']>(),
          },
          execute: async (_req, scope) => {
            const stream = createStream<Result<AnthropicMessagesStreamEventEx, OperationStreamError>, typeof scope>(scope, producer => (async function* () {
              yield ok({ type: 'ping' as const });
              if (!producer.signal.aborted) {
                await new Promise<void>(resolve => {
                  markSecondPullStarted();
                  producer.signal.addEventListener('abort', () => resolve(), { once: true });
                });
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
    const call = host.run(compile(cancelPipeline), {}, env.services);
    let cancelled = false;
    try {
      const res = await call;
      if (res.response.ok) {
        const reader = host.open(res.response.value.body);
        const first = await reader.next();
        if (!first.done) cancelledItems.push(first.value);
        const secondPull = reader.next();
        await secondPullStarted;
        host.cancel(call);
        cancelled = true;
        reader.discard();
        const second = await secondPull.catch(() => null);
        if (second !== null && !second.done) cancelledItems.push(second.value);
      }
    } finally {
      if (!cancelled) host.cancel(call);
      host.close();
    }
    const settled = await Promise.allSettled(bg);
    expect(settled.every(result => result.status === 'fulfilled')).toBe(true);
    expect(cancelledItems[0]).toEqual({ ok: true, value: { type: 'ping' } });
    expect(cancelledItems.every(item => item.ok || item.error.kind === 'aborted')).toBe(true);
    expect(cancelledItems.some(item => !item.ok && item.error.kind === 'incomplete')).toBe(false);
  });
});
