import { describe, expect, it } from 'vitest';

import { collectStream } from '../../../../../src/data-plane/pipelines/chat/common/lib/collect.ts';
import { createEnforceStreamCompletenessStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/enforce-stream-completeness.ts';
import {
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  renderOperationErrorResponse,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
  type RenderedHttpError,
} from '../../../../../src/data-plane/pipelines/common/index.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { createStream, defineSpace, err, ok, required, type HttpHeaders, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesResult, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { openaiErrorBody } from '@floway-dev/protocols/common';
import { runStepStageContract } from '@floway-dev/test-utils';
import type { UpstreamStreamError } from '@floway-dev/upstream';

describe('chat/common/collect & chat/common/stream-completeness', () => {
  it('collects stream incrementally, discards remaining tail early on completion, and propagates live stream panics', async () => {
    const env = createTestPipelineEnv();
    const collectSpace = defineSpace<
      GatewayCoreOpRequest<'anthropicMessages'>,
      GatewayCoreOpResponse<'anthropicMessages'> & {
        collected: Result<AnthropicMessagesResult, RenderedHttpError>;
      },
      GatewayServices
    >();
    let drainedRemainder = false;

    const collectStage = collectSpace.stage.step({
      name: 'test:collect',
      response: {
        needs: GATEWAY_CORE_RESPONSE,
        consumes: ['response', 'outbound.http.head'],
        provides: { collected: required },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { response, 'outbound.http.head': headResult, ...rest } = res;
        if (!response.ok) {
          return {
            ...rest,
            collected: err(renderOperationErrorResponse(headResult, response.error, {
              wrapNonJson: (text, status) => openaiErrorBody(text || String(status), 'api_error'),
            })),
          };
        }
        let text = '';
        const collected = await collectStream(
          scope,
          response.value,
          {
            push: event => {
              if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
                text += event.delta.text;
              }
              if (event.type === 'message_stop') {
                return {
                  kind: 'done',
                  value: {
                    id: 'msg_1',
                    type: 'message',
                    role: 'assistant',
                    model: 'claude',
                    content: [{ type: 'text', text }],
                    stop_reason: 'end_turn',
                    stop_sequence: null,
                    usage: { input_tokens: 1, output_tokens: 1 },
                  } as AnthropicMessagesResult,
                };
              }
              return { kind: 'continue' };
            },
            finish: (): { readonly kind: 'error'; readonly error: RenderedHttpError } => ({
              kind: 'error',
              error: {
                head: { status: 502, headers: [] },
                body: { kind: 'json', value: openaiErrorBody('incomplete', 'api_error') },
              },
            }),
          },
          (streamErr): RenderedHttpError => ({
            head: { status: 502, headers: [] },
            body: { kind: 'json', value: openaiErrorBody(streamErr.kind, 'api_error') },
          }),
        );
        return { ...rest, collected };
      },
    });

    const earlyDone = await runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { collected: required },
      childRequestSpec: {},
      childResponseSpec: GATEWAY_CORE_RESPONSE,
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          try {
            yield ok({ type: 'content_block_delta' as const, index: 0, delta: { type: 'text_delta' as const, text: 'hello' } });
            yield ok({ type: 'message_stop' as const });
            // Trailing frame never needed by collector; background drain finishes it.
            yield ok({ type: 'ping' as const });
          } finally {
            drainedRemainder = true;
          }
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok(stream),
        };
      },
    });

    expect(earlyDone.response.collected.ok).toBe(true);
    if (earlyDone.response.collected.ok) {
      expect(earlyDone.response.collected.value.content).toEqual([{ type: 'text', text: 'hello' }]);
    }
    expect(drainedRemainder).toBe(true);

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
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
          throw new Error('live stream boom');
        })());
        return {
          'outbound.http.head': ok({ status: 200, headers: [] }),
          response: ok(stream),
        };
      },
    })).rejects.toThrow('live stream boom');
  });

  it('stream-completeness emits Err(incomplete) on truncated EOF, Err(aborted) when aborted, and exits cleanly when disposed early', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.anthropicMessages;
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

    // 1. Truncated stream (not aborted) -> Err({ kind: 'incomplete' }) while preserving outbound.http.head.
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
      next: async (_req, scope) => ({
        'outbound.http.head': ok({ status: 200, headers: [['x-upstream', 'ok']] }),
        response: ok(createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
        })())),
      }),
      onResponse: async (res, host) => {
        if (res['outbound.http.head'].ok) {
          observedStatus = res['outbound.http.head'].value.status;
          observedHeaders = res['outbound.http.head'].value.headers;
        }
        if (res.response.ok) {
          for await (const item of host.open(res.response.value)) truncatedItems.push(item);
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
      next: async (_req, scope) => ({
        response: ok(createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
          controller.abort('client-gone');
        })())),
      }),
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value)) abortedItems.push(item);
        }
      },
    });
    expect(abortedItems).toEqual([
      { ok: true, value: { type: 'ping' } },
      { ok: false, error: { kind: 'aborted', reason: 'client-gone' } },
    ]);

    // 3. Early disposal (disposeSignal.aborted) mid-stream must NOT synthesize Err(incomplete).
    let trackerCompleteChecks = 0;
    const disposeCompleteness = createEnforceStreamCompletenessStage('anthropicMessages', {
      missingTerminalMessage: 'Missing message_stop',
      createTracker: () => ({
        observe: () => {},
        isComplete: () => {
          trackerCompleteChecks += 1;
          return false;
        },
      }),
    });
    const releasePull: { fn?: () => void } = {};
    const disposedItems: unknown[] = [];
    await runStepStageContract({
      space,
      stage: disposeCompleteness,
      requestSpec: {},
      responseSpec: { response: required },
      childRequestSpec: {},
      childResponseSpec: { response: required },
      request: {},
      services: env.services,
      next: async (_req, scope) => ({
        response: ok(createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>, typeof scope>(scope, producer => (async function* () {
          yield ok({ type: 'ping' as const });
          await new Promise<void>(resolve => {
            releasePull.fn = resolve;
            producer.disposeSignal.addEventListener('abort', () => resolve(), { once: true });
          });
        })())),
      }),
      onResponse: async (res, host) => {
        if (res.response.ok) {
          const reader = host.open(res.response.value);
          const first = await reader.next();
          if (!first.done) disposedItems.push(first.value);
          const secondPull = reader.next();
          reader.discard();
          releasePull.fn?.();
          const second = await secondPull.catch(() => null);
          if (second !== null && !second.done) disposedItems.push(second.value);
        }
      },
    });
    expect(disposedItems).toEqual([{ ok: true, value: { type: 'ping' } }]);
    expect(trackerCompleteChecks).toBe(0);
  });
});
