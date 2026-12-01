import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  errorHttpResponse,
  jsonHttpResponse,
  localHttpHead,
  openaiInternalErrorPayload,
} from '../../../common/lib/errors.ts';
import { clientFrame } from '../../../common/lib/streaming.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { encodeChatSse, recordChatError } from '../../common/lib/chat-sse.ts';
import { collectChatStream, type ChatCollectionError } from '../../common/lib/collect.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { doneFrame, eventFrame, sseCommentFrame, sseFrame } from '@floway-dev/protocols/common';
import {
  createOpenAIChatCompletionsEventAccumulator,
  openaiChatCompletionsErrorPayloadMessage,
  openaiChatCompletionsProtocolFrameToSSEFrame,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  toInternalDebugError,
  type ProtocolStreamError,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiChatCompletions'>();

export interface EncodeOpenAIChatCompletionsOptions {
  readonly keepAliveIntervalMs?: number;
}

const collectionError = (error: ProtocolStreamError, aborted: boolean, reason: unknown): ChatCollectionError => {
  if (aborted) {
    return {
      status: 499,
      outcome: {
        kind: 'error',
        source: 'local',
        error: openaiInternalErrorPayload(toInternalDebugError(reason)),
      },
    };
  }
  return {
    status: 502,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: error.kind === 'protocol'
        && error.event !== undefined
        && openaiChatCompletionsErrorPayloadMessage(error.event) !== null
        ? error.event
        : openaiInternalErrorPayload(toInternalDebugError(error.cause)),
    },
  };
};

export const createEncodeOpenAIChatCompletionsStage = (
  options?: EncodeOpenAIChatCompletionsOptions,
) => defineStage({
  name: 'openaiChatCompletions.encode',
  through: {
    request: {
      needs: { delivery: required<ChatDelivery>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiChatCompletions'>>(),
        candidate: optional<SelectedCandidate>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  async execute(facts, scope) {
    const { http, outcome, ...answer } = await scope.next(facts);

    if (outcome.kind === 'error') {
      recordChatError(scope.services, outcome, scope.signal, answer.candidate);
      return { ...answer, http: errorHttpResponse(http, outcome, scope.signal.aborted) };
    }

    if (!facts.delivery.stream) {
      const accumulator = createOpenAIChatCompletionsEventAccumulator();
      const collected = await collectChatStream(
        'OpenAI Chat Completions',
        http,
        outcome.stream,
        scope,
        {
          accept(event) {
            const message = openaiChatCompletionsErrorPayloadMessage(event);
            if (message !== null) {
              return collectionError({ kind: 'protocol', cause: new Error(message), event: { ...event } }, false, undefined);
            }
            accumulator.accept(event);
          },
          finish: () => ({ kind: 'result', result: accumulator.result() }),
        },
        (error, aborted) => collectionError(error, aborted, scope.signal.reason),
      );
      if (collected.outcome.kind === 'error') {
        recordChatError(scope.services, collected.outcome, scope.signal, answer.candidate);
        return { ...answer, http: errorHttpResponse(collected.http, collected.outcome, scope.signal.aborted) };
      }
      return { ...answer, http: jsonHttpResponse(collected.http ?? localHttpHead(200), collected.outcome.result) };
    }

    const head = http ?? localHttpHead(200);
    const expectedChoices = facts.delivery.expectedChoices ?? 1;
    return {
      ...answer,
      http: encodeChatSse(head, outcome.stream, scope, {
        protocol: 'openaiChatCompletions',
        keepAlive: sseCommentFrame('keepalive'),
        ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
        encoder: () => {
          const finishedChoices = new Set<number>();
          return {
            event(event) {
              for (const { index, finish_reason: reason } of event.choices) {
                if (reason != null && Number.isInteger(index) && index >= 0 && index < expectedChoices) {
                  finishedChoices.add(index);
                }
              }
              const wire = openaiChatCompletionsProtocolFrameToSSEFrame(eventFrame(event), {
                includeUsageChunk: facts.delivery.includeUsageChunk === true,
              });
              return wire === null ? null : clientFrame(event, wire);
            },
            isInBandError: event => openaiChatCompletionsErrorPayloadMessage(event),
            error(failure) {
              const event = failure.kind === 'protocol'
                && failure.event !== undefined
                && openaiChatCompletionsErrorPayloadMessage(failure.event) !== null
                ? failure.event
                : openaiInternalErrorPayload(toInternalDebugError(failure.cause));
              return [clientFrame(event, sseFrame(JSON.stringify(event)))];
            },
            done() {
              if (finishedChoices.size !== expectedChoices) {
                return {
                  error: {
                    kind: 'protocol',
                    cause: new Error('OpenAI Chat Completions stream ended before all choices finished.'),
                  },
                };
              }
              return [{ frame: doneFrame(), wire: sseFrame('[DONE]') }];
            },
            panic(error) {
              const event = openaiInternalErrorPayload(toInternalDebugError(error));
              return [clientFrame(event, sseFrame(JSON.stringify(event)))];
            },
          };
        },
      }),
    };
  },
});

export const encodeOpenAIChatCompletions = createEncodeOpenAIChatCompletionsStage();
