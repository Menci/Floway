import { gatewayFactsFor, type SelectedCandidate } from '../../../common/facts.ts';
import {
  allowsBody,
  encodedHttpResponse,
  errorHttpResponse,
  jsonHttpResponse,
  localHttpHead,
  openaiInternalErrorPayload,
} from '../../../common/lib/errors.ts';
import {
  DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS,
  isNativeOpenAISseError,
  readNextWithKeepAlive,
  serializeSseFrame,
} from '../../../common/lib/streaming.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required, type Result } from '@floway-dev/pipeline';
import {
  doneFrame,
  eventFrame,
  isJsonObject,
  isOpenAIUsageOnlyEventShape,
  sseCommentFrame,
  sseFrame,
} from '@floway-dev/protocols/common';
import type {
  OpenAICompletionsPayload,
  OpenAICompletionsStreamEvent,
} from '@floway-dev/protocols/openai-completions';
import {
  toInternalDebugError,
  type ProtocolStreamError,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

const utf8 = new TextEncoder();
const KEEP_ALIVE_BYTES = utf8.encode(serializeSseFrame(sseCommentFrame('keepalive')));
const STREAM_HEADERS: HttpHeaders = [
  ['cache-control', 'no-cache'],
  ['x-accel-buffering', 'no'],
];

const hasOutputText = (event: OpenAICompletionsStreamEvent): boolean =>
  Array.isArray(event.choices) && event.choices.some(choice => typeof choice.text === 'string' && choice.text.length > 0);

const { defineStage } = gatewayFactsFor<'openaiCompletions'>();

export const encodeOpenAICompletions = defineStage({
  name: 'openaiCompletions.encode',
  through: {
    request: {
      needs: {
        payload: required<OpenAICompletionsPayload>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiCompletions'>>(),
        candidate: optional<SelectedCandidate>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
      },
      consumes: ['outcome'],
    },
  },
  async execute(facts, scope) {
    const streamOptions = facts.payload.stream_options;
    const includeUsage = isJsonObject(streamOptions) && streamOptions.include_usage === true;
    const { http, outcome, ...rest } = await scope.next(facts);

    if (outcome.kind === 'error') {
      if (scope.signal.aborted) {
        scope.services.dump?.failed(scope.signal.reason);
      } else {
        scope.services.dump?.error(
          outcome.source === 'upstream' ? 'upstream' : 'gateway',
          rest.candidate?.upstream.id,
        );
      }
      return { ...rest, http: errorHttpResponse(http, outcome, scope.signal.aborted) };
    }

    const head = http ?? localHttpHead(200);
    if (outcome.kind === 'result') {
      return { ...rest, http: jsonHttpResponse(head, outcome.result) };
    }

    if (!allowsBody(head.status)) {
      scope.discard(outcome.stream);
      return { ...rest, http: encodedHttpResponse(head, null, 'text/event-stream', STREAM_HEADERS) };
    }

    const body = scope.wrapStream<OpenAICompletionsStreamEvent, ProtocolStreamError, Uint8Array, HttpStreamError>(
      outcome.stream,
      async function* (inner, producer) {
        const cursor = producer.read(inner);
        let observedOutput = false;

        const emit = (
          data: string,
          eventName?: string,
        ): Result<Uint8Array, HttpStreamError> => ({
          ok: true,
          value: utf8.encode(serializeSseFrame(sseFrame(data, eventName))),
        });

        try {
          while (true) {
            let stepResult:
              | { readonly kind: 'item'; readonly item: IteratorResult<Result<OpenAICompletionsStreamEvent, ProtocolStreamError>, void> }
              | { readonly kind: 'panic'; readonly error: unknown }
              | undefined;

            for await (const step of readNextWithKeepAlive(cursor, producer.signal, KEEP_ALIVE_BYTES, DOWNSTREAM_KEEP_ALIVE_INTERVAL_MS)) {
              if (step.kind === 'keepalive') {
                yield { ok: true, value: step.bytes };
                continue;
              }
              stepResult = step;
            }

            if (stepResult === undefined) return;
            if (stepResult.kind === 'panic') throw stepResult.error;
            if (stepResult.item.done) {
              producer.services.dump?.clientFrame(doneFrame());
              yield emit('[DONE]');
              return;
            }

            const item = stepResult.item.value;
            if (!item.ok) {
              if (producer.signal.aborted) {
                yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                return;
              }
              producer.services.dump?.failed(item.error.cause);
              if (
                item.error.kind === 'protocol'
                && item.error.event !== undefined
                && isNativeOpenAISseError(item.error.event, item.error.eventName)
              ) {
                producer.services.dump?.clientFrame(eventFrame(item.error.event));
                yield emit(JSON.stringify(item.error.event), item.error.eventName);
                return;
              }
              const payload = openaiInternalErrorPayload(toInternalDebugError(item.error.cause));
              producer.services.dump?.clientFrame(eventFrame(payload));
              yield emit(JSON.stringify(payload));
              return;
            }

            const event = item.value;
            const frame = eventFrame(event);
            if (!observedOutput && head.startedAt !== undefined && hasOutputText(event)) {
              producer.services.dump?.firstOutput(head.startedAt);
              observedOutput = true;
            }
            producer.services.dump?.clientFrame(frame);
            if (includeUsage || !isOpenAIUsageOnlyEventShape(event)) {
              yield emit(JSON.stringify(event));
            }
          }
        } catch (panic) {
          if (!producer.signal.aborted) {
            producer.log.withError(panic).error('Mid-stream panic while encoding OpenAI Completions HTTP stream');
            producer.services.dump?.failed(panic);
            const payload = openaiInternalErrorPayload(toInternalDebugError(panic));
            producer.services.dump?.clientFrame(eventFrame(payload));
            yield emit(JSON.stringify(payload));
            producer.discard(inner);
            return;
          }
          throw panic;
        }
      },
    );

    return { ...rest, http: encodedHttpResponse(head, body, 'text/event-stream', STREAM_HEADERS) };
  },
});
