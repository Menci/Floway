import { describe, expect, it } from 'vitest';

import { collectStream } from '../../../../../src/data-plane/pipelines/chat/common/collect.ts';
import { createStreamCompletenessStage } from '../../../../../src/data-plane/pipelines/chat/common/stream-completeness.ts';
import {
  gatewayCoreSpaces,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/space.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { createStream, defineSpace, ok, required, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesResult, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { runStepStageContract } from '@floway-dev/test-utils';
import { jsonProtocolError, streamOutcome, type ProtocolError, type UpstreamStreamError } from '@floway-dev/upstream';

describe('chat/common/collect & chat/common/stream-completeness', () => {
  it('collects stream incrementally, discards remaining tail early on completion, and propagates live stream panics', async () => {
    const env = createTestPipelineEnv();
    const collectSpace = defineSpace<
      GatewayCoreOpRequest<'anthropicMessages'>,
      GatewayCoreOpResponse<'anthropicMessages'> & {
        collected:
          | { readonly kind: 'result'; readonly value: AnthropicMessagesResult }
          | { readonly kind: 'error'; readonly error: ProtocolError };
      },
      GatewayServices
    >();
    let drainedRemainder = false;

    const collectStage = collectSpace.stage.step({
      name: 'test:collect',
      response: {
        needs: { http: required, outcome: required },
        consumes: ['outcome'],
        provides: { collected: required },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { outcome, ...rest } = res;
        if (outcome.kind !== 'stream') {
          return { ...rest, collected: outcome };
        }
        let text = '';
        const collected = await collectStream(
          scope,
          outcome.stream,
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
            finish: () => ({ kind: 'error', error: jsonProtocolError(502, { error: { message: 'incomplete' } }, 'upstream') }),
          },
          streamErr => jsonProtocolError(502, { error: { message: streamErr.kind } }, 'upstream'),
        );
        return { ...rest, collected };
      },
    });

    const earlyDone = await runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { http: required, collected: required },
      childRequestSpec: {},
      childResponseSpec: { http: required, outcome: required },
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
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: streamOutcome(stream) };
      },
    });

    expect(earlyDone.response.collected.kind).toBe('result');
    if (earlyDone.response.collected.kind === 'result') {
      expect(earlyDone.response.collected.value.content).toEqual([{ type: 'text', text: 'hello' }]);
    }
    expect(drainedRemainder).toBe(true);

    // Live stream panic propagates as a stage panic.
    await expect(runStepStageContract({
      space: collectSpace,
      stage: collectStage,
      requestSpec: {},
      responseSpec: { http: required, collected: required },
      childRequestSpec: {},
      childResponseSpec: { http: required, outcome: required },
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
          throw new Error('live stream boom');
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: streamOutcome(stream) };
      },
    })).rejects.toThrow('live stream boom');
  });

  it('stream-completeness emits Err(incomplete) on truncated 2xx EOF and Err(aborted) when aborted', async () => {
    const env = createTestPipelineEnv();
    const space = gatewayCoreSpaces.anthropicMessages;
    const completeness = createStreamCompletenessStage('anthropicMessages', {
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

    // Truncated stream (not aborted) -> Err({ kind: 'incomplete' }).
    const truncatedItems: unknown[] = [];
    await runStepStageContract({
      space,
      stage: completeness,
      requestSpec: {},
      responseSpec: { outcome: required },
      childRequestSpec: {},
      childResponseSpec: { outcome: required },
      request: {},
      services: env.services,
      next: async (_req, scope) => ({
        outcome: streamOutcome(
          createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'ping' as const });
          })()),
        ),
      }),
      onResponse: async (res, host) => {
        if (res.outcome.kind === 'stream') {
          for await (const item of host.open(res.outcome.stream)) truncatedItems.push(item);
        }
      },
    });
    expect(truncatedItems).toEqual([
      { ok: true, value: { type: 'ping' } },
      { ok: false, error: { kind: 'incomplete', message: 'Missing message_stop' } },
    ]);

    // Truncated stream while aborted -> Err({ kind: 'aborted' }).
    const controller = new AbortController();
    const abortedItems: unknown[] = [];
    await runStepStageContract({
      space,
      stage: completeness,
      requestSpec: {},
      responseSpec: { outcome: required },
      childRequestSpec: {},
      childResponseSpec: { outcome: required },
      request: {},
      services: env.services,
      signal: controller.signal,
      next: async (_req, scope) => ({
        outcome: streamOutcome(
          createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'ping' as const });
            controller.abort('client-gone');
          })()),
        ),
      }),
      onResponse: async (res, host) => {
        if (res.outcome.kind === 'stream') {
          for await (const item of host.open(res.outcome.stream)) abortedItems.push(item);
        }
      },
    });
    expect(abortedItems).toEqual([
      { ok: true, value: { type: 'ping' } },
      { ok: false, error: { kind: 'aborted', reason: 'client-gone' } },
    ]);
  });
});
