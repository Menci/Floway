import type { SelectedCandidate } from '../../../common/facts.ts';
import { errorHttpResponse, jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { encodeChatSse, recordChatError } from '../../common/lib/chat-sse.ts';
import { collectChatStream } from '../../common/lib/collect.ts';
import { openAIResponsesCollectionError, standaloneOpenAIResponsesFailedEvent } from '../lib/errors.ts';
import { openAIResponsesSseFrames } from '../lib/http-stream-frames.ts';
import {
  OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
  OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
} from '../lib/response-headers.ts';
import { setHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { eventFrame, sseCommentFrame } from '@floway-dev/protocols/common';
import {
  OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'openaiResponses'>();

export interface EncodeOpenAIResponsesOptions {
  readonly keepAliveIntervalMs?: number;
}

export const createEncodeOpenAIResponsesStage = (
  options?: EncodeOpenAIResponsesOptions,
) => defineStage({
  name: 'openaiResponses.encode',
  through: {
    request: {
      needs: { delivery: required<ChatDelivery>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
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
      let response: OpenAIResponsesResultEx | undefined;
      let errorNotification: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
      let standaloneFailedEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'response.failed' }> | undefined;
      const collected = await collectChatStream<OpenAIResponsesStreamEventEx, OpenAIResponsesResultEx>(
        'OpenAI Responses',
        http,
        outcome.stream,
        scope,
        {
          accept(event) {
            if (event.type === 'error') {
              errorNotification = event;
              return;
            }
            if (event.type === 'response.completed' || event.type === 'response.incomplete') {
              response = event.response;
              return;
            }
            if (event.type === 'response.failed') {
              if (errorNotification !== undefined) {
                return openAIResponsesCollectionError(
                  {
                    kind: 'protocol',
                    cause: new Error('OpenAI Responses stream failed'),
                    event: { notification: errorNotification, failed: event },
                  },
                  false,
                  undefined,
                );
              }
              response = event.response;
            }
          },
          finish() {
            if (response !== undefined) return { kind: 'result', result: response };
            if (errorNotification !== undefined) {
              return openAIResponsesCollectionError(
                {
                  kind: 'protocol',
                  cause: new Error('OpenAI Responses stream failed'),
                  event: { notification: errorNotification },
                },
                false,
                undefined,
              );
            }
            return openAIResponsesCollectionError(
              { kind: 'protocol', cause: new Error(OPENAI_RESPONSES_MISSING_TERMINAL_MESSAGE) },
              false,
              undefined,
            );
          },
        },
        (error, aborted) => {
          if (!aborted) {
            const standaloneFailed = standaloneOpenAIResponsesFailedEvent(error, errorNotification);
            if (standaloneFailed !== undefined) {
              standaloneFailedEvent = standaloneFailed;
              return { kind: 'result', result: standaloneFailed.response };
            }
          }
          return openAIResponsesCollectionError(
            errorNotification !== undefined && !aborted
              ? {
                  kind: 'protocol',
                  cause: error.cause,
                  event: { notification: errorNotification },
                }
              : error,
            aborted,
            scope.signal.reason,
          );
        },
      );
      if (collected.outcome.kind === 'error') {
        recordChatError(scope.services, collected.outcome, scope.signal, answer.candidate);
        return { ...answer, http: errorHttpResponse(collected.http, collected.outcome, scope.signal.aborted) };
      }
      if (standaloneFailedEvent !== undefined) {
        scope.services.dump?.clientFrame(eventFrame(standaloneFailedEvent));
      }
      if (collected.outcome.result.status === 'failed') {
        scope.services.dump?.failed(collected.outcome.result.error?.message ?? 'OpenAI Responses failed');
      }
      const head = collected.http ?? localHttpHead(200);
      const headers = setHeader(
        head.headers,
        OPENAI_RESPONSES_REASONING_INCLUDED_HEADER,
        OPENAI_RESPONSES_REASONING_INCLUDED_VALUE,
      );
      return { ...answer, http: jsonHttpResponse({ ...head, headers }, collected.outcome.result) };
    }

    const head = http ?? localHttpHead(200);
    return {
      ...answer,
      http: encodeChatSse(head, outcome.stream, scope, {
        protocol: 'openaiResponses',
        keepAlive: sseCommentFrame('keepalive'),
        headers: [[OPENAI_RESPONSES_REASONING_INCLUDED_HEADER, OPENAI_RESPONSES_REASONING_INCLUDED_VALUE]],
        ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
        encoder: openAIResponsesSseFrames,
      }),
    };
  },
});

export const encodeOpenAIResponses = createEncodeOpenAIResponsesStage();
