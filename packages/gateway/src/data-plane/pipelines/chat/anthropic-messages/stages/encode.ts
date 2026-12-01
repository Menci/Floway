import type { SelectedCandidate } from '../../../common/facts.ts';
import { errorHttpResponse, jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { clientFrame } from '../../../common/lib/streaming.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { encodeChatSse, recordChatError } from '../../common/lib/chat-sse.ts';
import { collectChatStream, type ChatCollectionError } from '../../common/lib/collect.ts';
import { anthropicMessagesDebugError } from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE,
  anthropicMessagesProtocolFrameToSSEFrame,
  createAnthropicMessagesEventAccumulator,
} from '@floway-dev/protocols/anthropic-messages';
import { eventFrame, isJsonObject, sseFrame } from '@floway-dev/protocols/common';
import type { ProtocolStreamError, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

export interface EncodeAnthropicMessagesOptions {
  readonly keepAliveIntervalMs?: number;
}

const isAnthropicMessagesErrorEnvelope = (value: unknown): value is Record<string, unknown> =>
  isJsonObject(value) && value.type === 'error' && isJsonObject(value.error);

const collectionError = (error: ProtocolStreamError, aborted: boolean, reason: unknown): ChatCollectionError => {
  if (aborted) {
    return {
      status: 499,
      outcome: {
        kind: 'error',
        source: 'local',
        error: anthropicMessagesDebugError(reason),
      },
    };
  }
  return {
    status: 502,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: error.kind === 'protocol' && isAnthropicMessagesErrorEnvelope(error.event)
        ? error.event
        : anthropicMessagesDebugError(error.cause),
    },
  };
};

export const createEncodeAnthropicMessagesStage = (
  options?: EncodeAnthropicMessagesOptions,
) => defineStage({
  name: 'anthropicMessages.encode',
  through: {
    request: {
      needs: { delivery: required<ChatDelivery>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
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
      const accumulator = createAnthropicMessagesEventAccumulator();
      let started = false;
      let stopped = false;
      const collected = await collectChatStream(
        'Anthropic Messages',
        http,
        outcome.stream,
        scope,
        {
          accept(event) {
            if (event.type === 'message_start') started = true;
            if (event.type === 'message_stop') stopped = true;
            if (event.type === 'message_delta' && !started) {
              return collectionError(
                { kind: 'protocol', cause: new Error('Messages message_delta arrived before message_start') },
                false,
                undefined,
              );
            }
            if (event.type === 'error') {
              return collectionError(
                { kind: 'protocol', cause: new Error(event.error.message), event: { ...event } },
                false,
                undefined,
              );
            }
            accumulator.accept(event);
          },
          finish() {
            if (!started) {
              return collectionError(
                { kind: 'protocol', cause: new Error('Messages stream ended without message_start') },
                false,
                undefined,
              );
            }
            if (!stopped) {
              return collectionError(
                { kind: 'protocol', cause: new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE) },
                false,
                undefined,
              );
            }
            return { kind: 'result', result: accumulator.result() };
          },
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
    return {
      ...answer,
      http: encodeChatSse(head, outcome.stream, scope, {
        protocol: 'anthropicMessages',
        keepAlive: sseFrame(JSON.stringify({ type: 'ping' }), 'ping'),
        ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
        encoder: () => {
          let stopped = false;
          return {
            event(event) {
              if (event.type === 'message_stop') stopped = true;
              const wire = anthropicMessagesProtocolFrameToSSEFrame(eventFrame(event));
              return wire === null ? null : clientFrame(event, wire);
            },
            isInBandError: event => (event.type === 'error' ? event.error.message : null),
            error(failure) {
              // Anthropic's SSE error body uses its Messages API error types.
              // https://github.com/anthropics/anthropic-sdk-typescript/blob/3f13f60335f8bcf91a782785f4f16e4267c999ad/src/resources/shared.ts#L247-L255
              const event = failure.kind === 'protocol' && isAnthropicMessagesErrorEnvelope(failure.event)
                ? failure.event
                : anthropicMessagesDebugError(failure.cause, 'api_error');
              return [clientFrame(event, sseFrame(JSON.stringify(event), 'error'))];
            },
            done() {
              if (stopped) return [];
              return {
                error: {
                  kind: 'protocol',
                  cause: new Error(ANTHROPIC_MESSAGES_MISSING_TERMINAL_MESSAGE),
                },
              };
            },
            panic(error) {
              const event = anthropicMessagesDebugError(error, 'api_error');
              return [clientFrame(event, sseFrame(JSON.stringify(event), 'error'))];
            },
          };
        },
      }),
    };
  },
});

export const encodeAnthropicMessages = createEncodeAnthropicMessagesStage();
