import type { SelectedCandidate } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { clientFrame } from '../../../common/lib/streaming.ts';
import { chatFactsFor, type ChatDelivery } from '../../common/facts.ts';
import { encodeChatSse, recordChatError } from '../../common/lib/chat-sse.ts';
import { collectChatStream, type ChatCollectionError } from '../../common/lib/collect.ts';
import {
  geminiGenerateContentInternalErrorPayload,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorResponse,
  normalizeGeminiGenerateContentError,
} from '../lib/errors.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { eventFrame, sseRawFrame } from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentCandidateCompletion,
  createGeminiGenerateContentEventAccumulator,
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  geminiGenerateContentProtocolFrameToSSEFrame,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentTerminalEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  toInternalDebugError,
  type ProtocolStreamError,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

export interface EncodeGeminiGenerateContentOptions {
  readonly keepAliveIntervalMs?: number;
}

const collectionError = (error: ProtocolStreamError, aborted: boolean, reason: unknown): ChatCollectionError => {
  if (aborted) {
    const debug = toInternalDebugError(reason);
    return {
      status: 499,
      outcome: {
        kind: 'error',
        source: 'local',
        error: {
          error: {
            code: 499,
            message: debug.message,
            status: 'CANCELLED',
          },
        },
      },
    };
  }
  const event = error.kind === 'protocol' ? error.event : undefined;
  const rpc = isGeminiGenerateContentErrorResponse(event);
  const status = rpc ? googleRpcHttpStatusCode(event.error.code) : 502;
  return {
    status,
    outcome: {
      kind: 'error',
      source: 'upstream',
      error: rpc ? event : geminiGenerateContentInternalErrorPayload(status, toInternalDebugError(error.cause)),
    },
  };
};

export const createEncodeGeminiGenerateContentStage = (
  options?: EncodeGeminiGenerateContentOptions,
) => defineStage({
  name: 'geminiGenerateContent.encode',
  through: {
    request: {
      needs: { delivery: required<ChatDelivery>() },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'geminiGenerateContent'>>(),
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
      return {
        ...answer,
        http: normalizeGeminiGenerateContentError(http, outcome, scope.signal.aborted),
      };
    }

    if (!facts.delivery.stream) {
      const accumulator = createGeminiGenerateContentEventAccumulator();
      const completion = createGeminiGenerateContentCandidateCompletion();
      let sawTerminal = false;
      const collected = await collectChatStream(
        'Gemini Generate Content',
        http,
        outcome.stream,
        scope,
        {
          accept(event) {
            if (isGeminiGenerateContentErrorEvent(event)) {
              return collectionError(
                { kind: 'protocol', cause: new Error(event.error.message), event: { ...event } },
                false,
                undefined,
              );
            }
            if (isGeminiGenerateContentTerminalEvent(event)) {
              sawTerminal = true;
            } else {
              completion.observe(event);
            }
            accumulator.accept(event);
          },
          finish() {
            if (!sawTerminal && !completion.isComplete()) {
              return collectionError(
                { kind: 'protocol', cause: new Error(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE) },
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
        return {
          ...answer,
          http: normalizeGeminiGenerateContentError(collected.http, collected.outcome, scope.signal.aborted),
        };
      }
      return { ...answer, http: jsonHttpResponse(collected.http ?? localHttpHead(200), collected.outcome.result) };
    }

    const head = http ?? localHttpHead(200);
    return {
      ...answer,
      http: encodeChatSse(head, outcome.stream, scope, {
        protocol: 'geminiGenerateContent',
        // GenerateContent defines no keep-alive event, and Google's Go/Python SDKs reject SSE comments;
        // an empty `\n\n` event is the only idle frame every official SDK skips cleanly.
        // https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L494-L553
        // https://github.com/googleapis/go-genai/blob/14c58404fc12605053e7f2fab4986cb442c2a6c6/api_client.go#L660-L663
        keepAlive: sseRawFrame('\n\n'),
        ...(options?.keepAliveIntervalMs !== undefined ? { keepAliveIntervalMs: options.keepAliveIntervalMs } : {}),
        encoder: () => {
          const completion = createGeminiGenerateContentCandidateCompletion();
          let sawTerminal = false;
          return {
            event(event) {
              if (isGeminiGenerateContentTerminalEvent(event)) {
                sawTerminal = true;
              } else {
                completion.observe(event);
              }
              const wire = geminiGenerateContentProtocolFrameToSSEFrame(eventFrame(event));
              return wire === null ? null : clientFrame(event, wire);
            },
            isInBandError: event => (isGeminiGenerateContentErrorEvent(event) ? event.error.message : null),
            error(failure) {
              const event = failure.kind === 'protocol' && isGeminiGenerateContentErrorResponse(failure.event)
                ? failure.event
                : geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(failure.cause));
              return [clientFrame(event, sseRawFrame(JSON.stringify(event)))];
            },
            done() {
              if (sawTerminal || completion.isComplete()) return [];
              return {
                error: {
                  kind: 'protocol',
                  cause: new Error(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE),
                },
              };
            },
            panic(error) {
              const event = geminiGenerateContentInternalErrorPayload(500, toInternalDebugError(error));
              return [clientFrame(event, sseRawFrame(JSON.stringify(event)))];
            },
          };
        },
      }),
    };
  },
});

export const encodeGeminiGenerateContent = createEncodeGeminiGenerateContentStage();
