import { describe, expect, it } from 'vitest';

import { collectStream } from '../../../../../src/data-plane/pipelines/chat/common/collect.ts';
import { createEnforceStreamCompletenessStage } from '../../../../../src/data-plane/pipelines/chat/common/stages/enforce-stream-completeness.ts';
import {
  gatewayCoreSpaces,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
} from '../../../../../src/data-plane/pipelines/common/space.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { createStream, defineSpace, ok, required, type Result } from '@floway-dev/pipeline';
import { runStepStageContract } from '@floway-dev/pipeline/testing';
import type { AnthropicMessagesResult, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { jsonProtocolError, type ProtocolError, type UpstreamStreamError } from '@floway-dev/upstream';

describe('chat/common/collect & chat/common/stream-completeness', () => {
  it('collects stream incrementally, discards remaining tail early on completion, and propagates live stream panics', async () => {
    const env = createTestPipelineEnv();
    const collectSpace = defineSpace<
      GatewayCoreOpRequest<'anthropicMessages'>,
      GatewayCoreOpResponse<'anthropicMessages'> & {
        collected: Result<AnthropicMessagesResult, ProtocolError>;
      },
      GatewayServices
    >();
    let drainedRemainder = false;

    const collectStage = collectSpace.stage.step({
      name: 'test:collect',
      response: {
        needs: { 'http.head': required, response: required },
        consumes: ['response'],
        provides: { collected: required },
      },
      execute: async (req, scope) => {
        const res = await scope.next(req);
        const { response, ...rest } = res;
        if (!response.ok) {
          return { ...rest, collected: response };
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
      responseSpec: { 'http.head': required, collected: required },
      childRequestSpec: {},
      childResponseSpec: { 'http.head': required, response: required },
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
        return { 'http.head': { status: 200, headers: [] }, response: ok(stream) };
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
      responseSpec: { 'http.head': required, collected: required },
      childRequestSpec: {},
      childResponseSpec: { 'http.head': required, response: required },
      request: {},
      services: env.services,
      next: async (_req, scope) => {
        const stream = createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
          yield ok({ type: 'ping' as const });
          throw new Error('live stream boom');
        })());
        return { 'http.head': { status: 200, headers: [] }, response: ok(stream) };
      },
    })).rejects.toThrow('live stream boom');
  });

  it('stream-completeness emits Err(incomplete) on truncated 2xx EOF and Err(aborted) when aborted', async () => {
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

    // Truncated stream (not aborted) -> Err({ kind: 'incomplete' }).
    const truncatedItems: unknown[] = [];
    await runStepStageContract({
      space,
      stage: completeness,
      requestSpec: {},
      responseSpec: { response: required },
      childRequestSpec: {},
      childResponseSpec: { response: required },
      request: {},
      services: env.services,
      next: async (_req, scope) => ({
        response: ok(
          createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'ping' as const });
          })()),
        ),
      }),
      onResponse: async (res, host) => {
        if (res.response.ok) {
          for await (const item of host.open(res.response.value)) truncatedItems.push(item);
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
      responseSpec: { response: required },
      childRequestSpec: {},
      childResponseSpec: { response: required },
      request: {},
      services: env.services,
      signal: controller.signal,
      next: async (_req, scope) => ({
        response: ok(
          createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(scope, () => (async function* () {
            yield ok({ type: 'ping' as const });
            controller.abort('client-gone');
          })()),
        ),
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
  });
});
