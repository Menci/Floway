import type { ChatTargetApi } from './facts.ts';
import { SidecarDomain } from './sidecar-codec.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import { protocolErrorHeaders, protocolErrorStatus } from '../../common/errors.ts';
import type { GatewayOpFactSpace, GatewayServices } from '../../common/facts.ts';
import {
  err,
  headersToPlainEntries,
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import {
  encodeJsonBody,
  headersFromWebHeaders,
  type HttpResponseFact,
  type ProtocolError,
  type StreamWrapperScope,
  type UpstreamOutcome,
  type UpstreamRequestPayload,
  type UpstreamStreamError,
  type UpstreamStreamEvent,
} from '@floway-dev/upstream';

export const createTranslateEdge = <TargetOp extends ChatTargetApi>(
  space: GatewayOpFactSpace<TargetOp>,
) => ({
  space,
  request: {
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      http: required,
      outcome: required,
    },
    provides: {
      http: required,
      outcome: required,
    },
  },
} as const);

export interface TranslationTargetAnswer<TargetOp extends ChatTargetApi> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<TargetOp>;
}

export interface PairwiseTranslationOptions<
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetAnswer extends TranslationTargetAnswer<TargetOp>,
> {
  readonly sourceApi: SourceOp;
  readonly targetApi: TargetOp;
  readonly candidate: GatewayModelCandidate;
  readonly payload: UpstreamRequestPayload<SourceOp>;
  readonly scope: StreamWrapperScope & { readonly services: GatewayServices };
  readonly translate: (
    payload: UpstreamRequestPayload<SourceOp>,
    options: TranslateOptions,
  ) => Promise<
    | TranslateTrip<
      UpstreamRequestPayload<TargetOp>,
      UpstreamStreamEvent<SourceOp>,
      UpstreamStreamEvent<TargetOp>
    >
    | TranslateInputError
  >;
  readonly renderInputError: (error: TranslateInputError) => ProtocolError;
  readonly callTarget: (targetPayload: UpstreamRequestPayload<TargetOp>) => Promise<TargetAnswer>;
}

export type PairwiseTranslationResult<
  SourceOp extends ChatTargetApi,
  TargetAnswer extends { readonly http: HttpResponseFact | null },
> =
  | {
    readonly kind: 'in-place';
    readonly answer: {
      readonly http: null;
      readonly outcome: UpstreamOutcome<SourceOp>;
    };
  }
  | {
    readonly kind: 'handoff';
    readonly answer: Omit<TargetAnswer, 'outcome'> & {
      readonly outcome: UpstreamOutcome<SourceOp>;
    };
  };

// Adapts `@floway-dev/translate`'s ProtocolFrame streaming trip directly across
// a cross-space `into` boundary, capturing target-protocol upstream frames and
// error envelopes onto the per-run dump collector only on translated turns.
export const executePairwiseTranslation = async <
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetAnswer extends TranslationTargetAnswer<TargetOp>,
>(
  options: PairwiseTranslationOptions<SourceOp, TargetOp, TargetAnswer>,
): Promise<PairwiseTranslationResult<SourceOp, TargetAnswer>> => {
  const { scope, candidate, targetApi } = options;
  const translateOptions: TranslateOptions = {
    sidecarCodec: scope.services.sidecarCodecFactory.codecFor(SidecarDomain.TranslatedAssistantTurn),
    ...(candidate.model.limits.max_output_tokens !== undefined
      ? { fallbackMaxOutputTokens: candidate.model.limits.max_output_tokens }
      : {}),
  };

  const trip = await options.translate(options.payload, translateOptions);
  if (trip.type === 'input-error') {
    scope.services.dump?.error('gateway', candidate.upstream.id);
    return {
      kind: 'in-place',
      answer: {
        http: null,
        outcome: {
          kind: 'error',
          error: options.renderInputError(trip),
        } as UpstreamOutcome<SourceOp>,
      },
    };
  }

  scope.services.dump?.setUpstreamTargetApi(targetApi);
  const targetAnswer = await options.callTarget(trip.target);

  if (targetAnswer.outcome.kind === 'stream') {
    const translatedStream = scope.transformStream(targetAnswer.outcome.stream, reader =>
      (async function* (): AsyncGenerator<Result<UpstreamStreamEvent<SourceOp>, UpstreamStreamError>> {
        let sourceErr: UpstreamStreamError | null = null;
        const targetFrames = (async function* (): AsyncGenerator<ProtocolFrame<UpstreamStreamEvent<TargetOp>>> {
          for await (const item of reader) {
            if (!item.ok) {
              sourceErr = item.error;
              return;
            }
            const frame = eventFrame(item.value);
            scope.services.dump?.upstreamFrame(frame);
            yield frame;
          }
          const done = doneFrame();
          scope.services.dump?.upstreamFrame(done);
          yield done;
        })();

        try {
          for await (const frame of trip.events(targetFrames)) {
            if (sourceErr !== null) break;
            if (frame.type === 'done') return;
            yield ok(frame.event);
          }
          if (sourceErr !== null) {
            yield err(sourceErr);
          }
        } catch (error) {
          // If the target stream already delivered an ordinary Err, surface
          // that Err rather than converting EOF-triggered translator failure
          // into a live stream panic.
          if (sourceErr !== null) {
            yield err(sourceErr);
            return;
          }
          throw error;
        } finally {
          reader.discard();
        }
      })());

    return {
      kind: 'handoff',
      answer: {
        ...targetAnswer,
        outcome: {
          kind: 'stream',
          stream: translatedStream,
        } as UpstreamOutcome<SourceOp>,
      },
    };
  }

  if (targetAnswer.outcome.kind === 'error') {
    const upstreamError = targetAnswer.outcome.error;
    if (upstreamError.source === 'upstream') {
      const status = protocolErrorStatus(upstreamError, targetAnswer.http);
      const rawHeaders = protocolErrorHeaders(upstreamError, targetAnswer.http);
      const wireLines = headersToPlainEntries(rawHeaders);
      scope.services.dump?.upstreamApiError({
        status,
        headers: wireLines,
        body: upstreamError.body,
      });
      if (upstreamError.body !== null) {
        const rewritten = trip.error(status, new Headers(wireLines), upstreamError.body);
        if (rewritten !== undefined) {
          return {
            kind: 'handoff',
            answer: {
              ...targetAnswer,
              outcome: {
                kind: 'error',
                error: {
                  source: 'upstream',
                  status: rewritten.status,
                  headers: headersFromWebHeaders(rewritten.headers),
                  body: encodeJsonBody(rewritten.body),
                },
              } as UpstreamOutcome<SourceOp>,
            },
          };
        }
      }
    }
    return {
      kind: 'handoff',
      answer: {
        ...targetAnswer,
        outcome: {
          kind: 'error',
          error: upstreamError,
        } as UpstreamOutcome<SourceOp>,
      },
    };
  }

  throw new Error(`Invariant broken: translated target "${targetApi}" returned a scalar result instead of a stream or error`);
};
