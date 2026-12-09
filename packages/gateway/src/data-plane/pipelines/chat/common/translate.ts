import { SidecarDomain } from './sidecar-codec.ts';
import type { ChatTargetApi } from './space.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import { protocolErrorHeaders, protocolErrorStatus } from '../../common/errors.ts';
import { serializeBufferedHttpResponseBody } from '../../common/http-body.ts';
import { gatewayCoreSpaces, type GatewayServices } from '../../common/space.ts';
import {
  err,
  headersFromWebHeaders,
  headersToPlainEntries,
  ok,
  required,
  transformStream,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import { doneFrame, eventFrame, type ProtocolFrame } from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import type {
  HttpResponseHead,
  ProtocolError,
  UpstreamProtocolResponse,
  UpstreamRequestPayload,
  UpstreamStreamError,
  UpstreamStreamEvent,
} from '@floway-dev/upstream';

export const createTranslateEdge = <TargetOp extends ChatTargetApi>(
  targetOp: TargetOp,
) => ({
  space: gatewayCoreSpaces[targetOp],
  request: {
    provides: {
      payload: required,
    },
  },
  response: {
    needs: {
      'http.head': required,
      response: required,
    },
    provides: {
      'http.head': required,
      response: required,
    },
  },
} as const);

export interface TranslationTargetResponse<TargetOp extends ChatTargetApi> {
  readonly 'http.head': HttpResponseHead | null;
  readonly response: Result<UpstreamProtocolResponse<TargetOp>, ProtocolError>;
}

export interface PairwiseTranslationOptions<
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetRes extends TranslationTargetResponse<TargetOp>,
> {
  readonly sourceApi: SourceOp;
  readonly targetApi: TargetOp;
  readonly candidate: GatewayModelCandidate;
  readonly payload: UpstreamRequestPayload<SourceOp>;
  readonly scope: StageScope<GatewayServices>;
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
  readonly callTarget: (targetPayload: UpstreamRequestPayload<TargetOp>) => Promise<TargetRes>;
}

export type PairwiseTranslationResult<
  SourceOp extends ChatTargetApi,
  TargetRes extends { readonly 'http.head': HttpResponseHead | null },
> =
  | {
    readonly kind: 'in-place';
    readonly response: {
      readonly 'http.head': null;
      readonly response: Result<UpstreamProtocolResponse<SourceOp>, ProtocolError>;
    };
  }
  | {
    readonly kind: 'handoff';
    readonly response: Omit<TargetRes, 'response'> & {
      readonly response: Result<UpstreamProtocolResponse<SourceOp>, ProtocolError>;
    };
  };

// Adapts `@floway-dev/translate`'s ProtocolFrame streaming trip directly across
// a cross-space branch boundary, capturing target-protocol upstream frames and
// error envelopes onto the per-run dump collector only on translated turns.
export const executePairwiseTranslation = async <
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetRes extends TranslationTargetResponse<TargetOp>,
>(
  options: PairwiseTranslationOptions<SourceOp, TargetOp, TargetRes>,
): Promise<PairwiseTranslationResult<SourceOp, TargetRes>> => {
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
      response: {
        'http.head': null,
        response: err(options.renderInputError(trip)),
      },
    };
  }

  scope.services.dump?.setUpstreamTargetApi(targetApi);
  const targetRes = await options.callTarget(trip.target);

  if (targetRes.response.ok) {
    const translatedStream = transformStream(scope, targetRes.response.value, reader =>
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
      response: {
        ...targetRes,
        response: ok(translatedStream as UpstreamProtocolResponse<SourceOp>),
      },
    };
  }

  const upstreamError = targetRes.response.error;
  if (upstreamError.source === 'upstream') {
    const status = protocolErrorStatus(upstreamError, targetRes['http.head']);
    const rawHeaders = protocolErrorHeaders(upstreamError, targetRes['http.head']);
    const wireLines = headersToPlainEntries(rawHeaders);
    const errorBytes = serializeBufferedHttpResponseBody(upstreamError.body);
    scope.services.dump?.upstreamApiError({
      status,
      headers: wireLines,
      body: errorBytes,
    });
    if (errorBytes !== null) {
      const rewritten = trip.error(status, new Headers(wireLines), errorBytes);
      if (rewritten !== undefined) {
        return {
          kind: 'handoff',
          response: {
            ...targetRes,
            response: err({
              source: 'upstream',
              status: rewritten.status,
              headers: headersFromWebHeaders(rewritten.headers),
              body: { kind: 'json', value: rewritten.body },
            }),
          },
        };
      }
    }
  }
  return {
    kind: 'handoff',
    response: {
      ...targetRes,
      response: err(upstreamError),
    },
  };
};
