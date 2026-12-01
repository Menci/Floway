import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  SelectedCandidate,
} from '../../../common/facts.ts';
import { encodeUtf8 } from '../../../common/lib/body-reader.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { chatOperationFacts } from '../facts.ts';
import {
  headersFromWeb,
  headersToWeb,
  type HttpHeaders,
  type HttpResponseFact,
  type HttpStreamError,
} from '@floway-dev/http';
import { optional, required, type ManagedStream, type ProducerScope } from '@floway-dev/pipeline';
import { isJsonObject, type ProtocolStreamError } from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateTrip } from '@floway-dev/translate';
import type {
  ProtocolError,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamStreamItem,
} from '@floway-dev/upstream';

// Translates target protocol events directly into source protocol events
// without ProtocolFrame/DoneFrame bridge wrapping or sentinel Symbol throws.
export const translateEventStream = <TargetEvent, SourceEvent>(
  inner: ManagedStream<TargetEvent, ProtocolStreamError<HttpStreamError>>,
  scope: ProducerScope<GatewayServices>,
  translateEvents: (events: AsyncIterable<TargetEvent>) => AsyncIterable<SourceEvent>,
): ManagedStream<SourceEvent, ProtocolStreamError<HttpStreamError>> =>
  scope.wrapStream<TargetEvent, ProtocolStreamError<HttpStreamError>, SourceEvent, ProtocolStreamError<HttpStreamError>>(
    inner,
    async function* (source, producer) {
      const cursor = producer.read(source);
      let terminalError: ProtocolStreamError<HttpStreamError> | undefined;
      let sourceFinished = false;

      const targetIterable: AsyncIterable<TargetEvent> = {
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            const step = await cursor.next();
            if (step.done) {
              sourceFinished = true;
              return { done: true, value: undefined };
            }
            if (!step.value.ok) {
              terminalError = step.value.error;
              return { done: true, value: undefined };
            }
            return { done: false, value: step.value.value };
          },
        }),
      };

      try {
        for await (const translated of translateEvents(targetIterable)) {
          if (terminalError !== undefined) {
            // Suppress any synthetic EOF event emitted after an upstream Err.
            yield { ok: false, error: terminalError };
            return;
          }
          yield { ok: true, value: translated };
        }
      } catch (error) {
        if (terminalError !== undefined) {
          // A translator's EOF completeness check may throw after targetIterable
          // ended because of an upstream terminal Err; surface the upstream Err.
          yield { ok: false, error: terminalError };
          return;
        }
        throw error;
      }

      if (terminalError !== undefined) {
        yield { ok: false, error: terminalError };
        return;
      }

      if (!sourceFinished) {
        cursor.discard();
      }
    },
  );

export const rewriteTranslatedUpstreamError = (
  error: ProtocolError,
  http: HttpResponseFact | null,
  translateError: TranslateTrip<unknown, unknown, unknown>['error'],
): ProtocolError => {
  if (error.source !== 'upstream') return error;
  const status = error.status ?? http?.status;
  if (status === undefined) return error;

  const headers = error.headers ?? http?.headers ?? [];
  const bodyBytes = typeof error.body === 'string'
    ? encodeUtf8(error.body)
    : encodeUtf8(JSON.stringify(error.body));

  const rewritten = translateError(status, headersToWeb(headers), bodyBytes);
  if (rewritten === undefined) return error;

  return {
    source: 'upstream',
    status: rewritten.status,
    headers: headersFromWeb(rewritten.headers),
    body: typeof rewritten.body === 'string'
      ? rewritten.body
      : isJsonObject(rewritten.body)
        ? rewritten.body
        : JSON.stringify(rewritten.body),
  };
};

export interface PairwiseTranslateStageOptions<
  SourceOp extends UpstreamOperation,
  TargetOp extends UpstreamOperation,
> {
  readonly name?: string;
  readonly sourceOp: SourceOp;
  readonly targetOp: TargetOp;
  readonly targetApi: ChatTargetApi;
  readonly translate: (
    payload: UpstreamPayload<SourceOp>,
    candidate: ModelCandidate,
    scope: ProducerScope<GatewayServices>,
  ) => Promise<
    | TranslateTrip<UpstreamPayload<TargetOp>, UpstreamStreamItem<SourceOp>, UpstreamStreamItem<TargetOp>>
    | TranslateInputError
  >;
  readonly onInputError: (error: TranslateInputError) => ProtocolError;
}

export const createPairwiseTranslateStage = <
  SourceOp extends UpstreamOperation,
  TargetOp extends UpstreamOperation,
>(
  options: PairwiseTranslateStageOptions<SourceOp, TargetOp>,
) => chatOperationFacts<SourceOp>().defineStage({
  name: options.name ?? `translate:${options.sourceOp}->${options.targetOp}`,
  request: {
    needs: {
      'http.headers': required<HttpHeaders>(),
      auth: required<GatewayAuth>(),
      requestedModel: required<string>(),
      candidate: required<ModelCandidate>(),
      payload: required<UpstreamPayload<SourceOp>>(),
    },
  },
  into: {
    target: {
      target: chatOperationFacts<TargetOp>(),
      request: {
        provides: {
          payload: required<UpstreamPayload<TargetOp>>(),
          targetApi: required<ChatTargetApi>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<TargetOp>>(),
          selectedCandidate: optional<SelectedCandidate>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<SourceOp>>(),
          selectedCandidate: required<SelectedCandidate>(),
        },
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<SourceOp>>(),
    },
  },
  execute: async (facts, scope) => {
    const trip = await options.translate(facts.payload, facts.candidate, scope);
    if (trip.type === 'input-error') {
      const outcome: UpstreamOutcome<SourceOp> = { kind: 'error', error: options.onInputError(trip) };
      return {
        http: null,
        outcome,
      };
    }

    const back = await scope.into.target({
      ...facts,
      payload: trip.target,
      targetApi: options.targetApi,
    });

    const selectedCandidate: SelectedCandidate = {
      upstream: back.selectedCandidate?.upstream ?? facts.candidate.upstream,
      model: back.selectedCandidate?.model ?? facts.candidate.model,
      targetApi: back.selectedCandidate?.targetApi ?? options.targetApi,
      ...(back.selectedCandidate?.rules !== undefined
        ? { rules: back.selectedCandidate.rules }
        : facts.candidate.rules !== undefined ? { rules: facts.candidate.rules } : {}),
    };

    if (back.outcome.kind === 'stream') {
      const outcome: UpstreamOutcome<SourceOp> = {
        kind: 'stream',
        stream: translateEventStream(back.outcome.stream, scope, trip.events),
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    if (back.outcome.kind === 'error') {
      const outcome: UpstreamOutcome<SourceOp> = {
        kind: 'error',
        error: rewriteTranslatedUpstreamError(back.outcome.error, back.http, trip.error),
      };
      return {
        ...back,
        outcome,
        selectedCandidate,
      };
    }

    throw new Error(`Unexpected scalar result from streaming translation target ${options.targetOp}`);
  },
});
