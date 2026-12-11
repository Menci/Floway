import { sidecarCodecFactoryFor } from './codecs.ts';
import { SidecarDomain } from './sidecar-codec.ts';
import type { ChatTargetApi } from './target-picker.ts';
import { serializeBufferedHttpResponseBody } from '../../../common/lib/http-body.ts';
import type {
  GatewayCoreOutput,
  GatewayServices,
  UpstreamTranslationMeta,
} from '../../../common/space.ts';
import {
  carryResources,
  err,
  headersToPlainEntries,
  ok,
  transformStream,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  doneFrame,
  encodeJsonBody,
  eventFrame,
  type ProtocolFrame,
} from '@floway-dev/protocols/common';
import type { TranslateInputError, TranslateOptions, TranslateTrip } from '@floway-dev/translate';
import type {
  OperationError,
  OperationErrorResponse,
  OperationStreamError,
  ProtocolError,
  ProtocolOpMap,
  ProtocolResponse,
  ProtocolStreamEvent,
  UpstreamModel,
} from '@floway-dev/upstream';

const dumpBytesForError = (error: Extract<OperationError<unknown>, { readonly kind: 'protocol' | 'raw' }>): Uint8Array | null =>
  error.kind === 'protocol'
    ? encodeJsonBody(error.error)
    : serializeBufferedHttpResponseBody(error.body);

// Adapts `@floway-dev/translate`'s ProtocolFrame streaming trip across a
// cross-space branch boundary. Per-attempt translation metadata (`targetApi`
// and verbatim target-protocol error envelopes) returns through Space as
// `upstreamTranslation` so `runFailoverStage` stamps the dump collector solely
// for the winning candidate; lazy `upstreamFrame()` recording runs only when
// the winning stream is opened.
export const executePairwiseTranslation = async <
  SourceOp extends ChatTargetApi,
  TargetOp extends ChatTargetApi,
  TargetRes extends GatewayCoreOutput<TargetOp>,
>(
  options: {
    readonly sourceApi: SourceOp;
    readonly targetApi: TargetOp;
    readonly model: UpstreamModel;
    readonly payload: ProtocolOpMap[SourceOp]['request']['payload'];
    readonly scope: StageScope<GatewayServices>;
    readonly translate: (
      payload: ProtocolOpMap[SourceOp]['request']['payload'],
      options: TranslateOptions,
    ) => Promise<
      | TranslateTrip<
        ProtocolOpMap[TargetOp]['request']['payload'],
        ProtocolStreamEvent<SourceOp>,
        ProtocolStreamEvent<TargetOp>
      >
      | TranslateInputError
    >;
    readonly renderInputError: (error: TranslateInputError) => OperationErrorResponse<ProtocolError<SourceOp>>;
    readonly callTarget: (targetPayload: ProtocolOpMap[TargetOp]['request']['payload']) => Promise<TargetRes>;
  },
): Promise<
  | OperationErrorResponse<ProtocolError<SourceOp>>
  | (Omit<TargetRes, 'response' | 'outbound.http.head'>
    & GatewayCoreOutput<SourceOp>
    & { readonly upstreamTranslation?: UpstreamTranslationMeta })
> => {
  const { scope, model, targetApi } = options;
  const translateOptions: TranslateOptions = {
    sidecarCodec: sidecarCodecFactoryFor(scope.services).codecFor(SidecarDomain.TranslatedAssistantTurn),
    fallbackModel: model.id,
    ...(model.limits.max_output_tokens !== undefined
      ? { fallbackMaxOutputTokens: model.limits.max_output_tokens }
      : {}),
  };

  const trip = await options.translate(options.payload, translateOptions);
  if (trip.type === 'input-error') {
    return options.renderInputError(trip);
  }

  const targetRes = await options.callTarget(trip.target);

  if (targetRes.response.ok) {
    const targetStream = targetRes.response.value as Stream<ProtocolStreamEvent<TargetOp>, OperationStreamError>;
    const translatedStream = transformStream(scope, targetStream, (reader, producer) =>
      (async function* (): AsyncGenerator<Result<ProtocolStreamEvent<SourceOp>, OperationStreamError>> {
        let sourceErr: OperationStreamError | null = null;
        let targetDrained = false;
        const targetFrames = (async function* (): AsyncGenerator<ProtocolFrame<ProtocolStreamEvent<TargetOp>>> {
          for await (const item of reader) {
            if (!item.ok) {
              sourceErr = item.error;
              return;
            }
            if (producer.signal.aborted) return;
            const frame = eventFrame(item.value);
            producer.services.dump?.upstreamFrame(frame);
            yield frame;
          }
          targetDrained = true;
          if (producer.signal.aborted) return;
          const done = doneFrame();
          producer.services.dump?.upstreamFrame(done);
          yield done;
        })();

        try {
          for await (const frame of trip.events(targetFrames)) {
            if (sourceErr !== null) break;
            if (producer.signal.aborted) return;
            if (frame.type === 'done') {
              break;
            }
            yield ok(frame.event);
          }
          if (sourceErr !== null) {
            yield err(sourceErr);
            return;
          }
          if (producer.signal.aborted) return;
          // Target translators for terminal-event protocols finish upon
          // `message_stop` / `response.completed` before pulling the final EOF
          // step; finish reading to EOF so target metering settles as
          // succeeded before host teardown aborts the call scope.
          while (!targetDrained && !producer.signal.aborted && !(await reader.next()).done) {
            // Drain remaining tail to native EOF.
          }
        } catch (error) {
          // If the target stream already delivered an ordinary Err, surface
          // that Err rather than converting EOF-triggered translator failure
          // into a live stream panic.
          if (sourceErr !== null) {
            yield err(sourceErr);
            return;
          }
          if (producer.signal.aborted) return;
          throw error;
        } finally {
          reader.discard();
        }
      })());

    return {
      ...targetRes,
      upstreamTranslation: { targetApi },
      response: carryResources(
        ok(translatedStream as ProtocolResponse<SourceOp>),
        translatedStream,
      ),
    };
  }

  const upstreamError = targetRes.response.error;
  if (upstreamError.kind === 'transport' || upstreamError.kind === 'aborted') {
    return {
      ...targetRes,
      upstreamTranslation: { targetApi },
      response: err(upstreamError),
    };
  }

  const headResult = targetRes['outbound.http.head'];
  if (!headResult.ok) {
    throw new Error(`Invariant broken: ${upstreamError.kind} error arrived without outbound.http.head`);
  }

  const { status, headers: rawHeaders } = headResult.value;
  // Every `protocol` or `raw` error returned by a target-protocol pipeline is
  // in target-protocol shape and flows unconditionally through verbatim error
  // envelope capture and `trip.error` translation.
  const upstreamTranslation: UpstreamTranslationMeta = {
    targetApi,
    errorEnvelope: {
      status,
      headers: headersToPlainEntries(rawHeaders),
      body: dumpBytesForError(upstreamError),
    },
  };

  const jsonBody = upstreamError.kind === 'protocol'
    ? upstreamError.error
    : upstreamError.body.kind === 'json'
      ? upstreamError.body.value
      : undefined;
  if (jsonBody !== undefined) {
    const rewritten = trip.error(status, jsonBody);
    if (rewritten !== undefined) {
      return {
        ...targetRes,
        'outbound.http.head': rewritten.status === status
          ? headResult
          : ok({ status: rewritten.status, headers: rawHeaders }),
        response: err({
          kind: 'protocol',
          error: rewritten.body as ProtocolError<SourceOp>,
        }),
        upstreamTranslation,
      };
    }
  }

  return {
    ...targetRes,
    response: err(upstreamError.kind === 'raw'
      ? upstreamError
      : { kind: 'raw', body: { kind: 'json', value: upstreamError.error } }),
    upstreamTranslation,
  };
};
