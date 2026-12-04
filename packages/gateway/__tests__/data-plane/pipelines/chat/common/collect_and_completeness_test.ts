import { describe, expect, it } from 'vitest';

import { collectManagedStream } from '../../../../../src/data-plane/pipelines/chat/common/collect.ts';
import { createStreamCompletenessStage } from '../../../../../src/data-plane/pipelines/chat/common/stream-completeness.ts';
import { defineGatewayOpFacts } from '../../../../../src/data-plane/pipelines/common/facts.ts';
import { createTestPipelineEnv } from '../../common/test-fixtures.ts';
import { ok, required, type Result } from '@floway-dev/pipeline';
import type { AnthropicMessagesResult, AnthropicMessagesStreamEventEx } from '@floway-dev/protocols/anthropic-messages';
import { runThroughStageContract } from '@floway-dev/test-utils';
import { jsonProtocolError, type UpstreamStreamError } from '@floway-dev/upstream';

describe('chat/common/collect & chat/common/stream-completeness', () => {
  it('collects stream incrementally, discards remaining tail early on completion, and propagates live stream panics', async () => {
    const env = createTestPipelineEnv();
    const space = defineGatewayOpFacts<'anthropicMessages'>();
    let drainedRemainder = false;

    const collectStage = space.defineStage({
      name: 'test:collect',
      through: {
        response: {
          needs: { http: required, outcome: required },
          provides: { outcome: required },
        },
      },
      execute: async (facts, scope) => {
        const answer = await scope.next(facts);
        if (answer.outcome.kind !== 'stream') return answer;
        let text = '';
        const collected = await collectManagedStream(
          scope,
          answer.outcome.stream,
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
        return { ...answer, outcome: collected };
      },
    });

    const earlyDone = await runThroughStageContract({
      space,
      stage: collectStage,
      entry: {},
      exit: { http: required, outcome: required },
      childNeeds: {},
      childReturns: { http: required, outcome: required },
      facts: {},
      services: env.services,
      next: async (_facts, scope) => {
        const stream = scope.createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(() => (async function* () {
          try {
            yield ok({ type: 'content_block_delta' as const, index: 0, delta: { type: 'text_delta' as const, text: 'hello' } });
            yield ok({ type: 'message_stop' as const });
            // Trailing frame never needed by collector; background drain finishes it.
            yield ok({ type: 'ping' as const });
          } finally {
            drainedRemainder = true;
          }
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream' as const, stream } };
      },
    });

    expect(earlyDone.answer.outcome.kind).toBe('result');
    if (earlyDone.answer.outcome.kind === 'result') {
      expect(earlyDone.answer.outcome.value.content).toEqual([{ type: 'text', text: 'hello' }]);
    }
    expect(drainedRemainder).toBe(true);

    // Live stream panic propagates as a stage panic.
    await expect(runThroughStageContract({
      space,
      stage: collectStage,
      entry: {},
      exit: { http: required, outcome: required },
      childNeeds: {},
      childReturns: { http: required, outcome: required },
      facts: {},
      services: env.services,
      next: async (_facts, scope) => {
        const stream = scope.createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(() => (async function* () {
          yield ok({ type: 'ping' as const });
          throw new Error('live stream boom');
        })());
        return { http: { status: 200, statusText: 'OK', headers: [] }, outcome: { kind: 'stream' as const, stream } };
      },
    })).rejects.toThrow('live stream boom');
  });

  it('stream-completeness emits Err(incomplete) on truncated 2xx EOF and Err(aborted) when aborted', async () => {
    const env = createTestPipelineEnv();
    const space = defineGatewayOpFacts<'anthropicMessages'>();
    const completeness = createStreamCompletenessStage<'anthropicMessages'>({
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
    await runThroughStageContract({
      space,
      stage: completeness,
      entry: {},
      exit: { outcome: required },
      childNeeds: {},
      childReturns: { outcome: required },
      facts: {},
      services: env.services,
      next: async (_facts, scope) => ({
        outcome: {
          kind: 'stream' as const,
          stream: scope.createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(() => (async function* () {
            yield ok({ type: 'ping' as const });
          })()),
        },
      }),
      onAnswer: async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const item of host.read(answer.outcome.stream)) truncatedItems.push(item);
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
    await runThroughStageContract({
      space,
      stage: completeness,
      entry: {},
      exit: { outcome: required },
      childNeeds: {},
      childReturns: { outcome: required },
      facts: {},
      services: env.services,
      signal: controller.signal,
      next: async (_facts, scope) => ({
        outcome: {
          kind: 'stream' as const,
          stream: scope.createStream<Result<AnthropicMessagesStreamEventEx, UpstreamStreamError>>(() => (async function* () {
            yield ok({ type: 'ping' as const });
            controller.abort('client-gone');
          })()),
        },
      }),
      onAnswer: async (answer, host) => {
        if (answer.outcome.kind === 'stream') {
          for await (const item of host.read(answer.outcome.stream)) abortedItems.push(item);
        }
      },
    });
    expect(abortedItems).toEqual([
      { ok: true, value: { type: 'ping' } },
      { ok: false, error: { kind: 'aborted', reason: 'client-gone' } },
    ]);
  });
});
