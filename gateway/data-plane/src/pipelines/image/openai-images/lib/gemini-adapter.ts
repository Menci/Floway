import {
  bufferedBodyText,
  operationStreamErrorToError,
  protocolError,
  serializeBufferedHttpResponseBody,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import {
  createStream,
  deleteHeader,
  err,
  headersToPlainEntries,
  ok,
  type Err,
  type HttpHeaders,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  eventFrame,
  isJsonObject,
  openaiErrorBody,
  sseFrame,
  type OpenAIErrorBodyEx,
} from '@floway-dev/protocols/common';
import {
  createGeminiGenerateContentEventAccumulator,
  googleRpcHttpStatusCode,
  isGeminiGenerateContentErrorEvent,
  type GeminiGenerateContentErrorResponse,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesStreamEvent,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  openAIImagesCompletedItemFromResult,
  openAIImagesResultFromGeminiResponse,
  type OpenAIImageResponseEchoMetadata,
} from '@floway-dev/translate/images';
import {
  operationOk,
  type OperationError,
  type OperationStreamError,
  type ProtocolOperationResult,
} from '@floway-dev/upstream';

const openAIErrorTypeForStatus = (status: number): string => {
  if (status === 400 || status === 404 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'api_error';
};

const stripBodyHeaders = (headers: HttpHeaders): HttpHeaders =>
  deleteHeader(deleteHeader(headers, 'content-type'), 'content-length');

const openAIStreamErrorItem = (
  status: number,
  message: string,
): OpenAIImagesStreamItem => {
  const event: OpenAIImagesStreamEvent = {
    type: 'error',
    ...openaiErrorBody(message, openAIErrorTypeForStatus(status)),
  };
  return {
    event,
    frame: sseFrame(JSON.stringify(event), 'error'),
  };
};

export const translateGeminiErrorToOpenAI = (
  error: OperationError<GeminiGenerateContentErrorResponse>,
): {
  readonly response: Err<OperationError<OpenAIErrorBodyEx>>;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  if (error.kind === 'transport' || error.kind === 'aborted') {
    return {
      response: err(error),
      upstreamTranslation: { targetApi: 'geminiGenerateContent' },
    };
  }

  const { status, headers } = error.head;
  const cleanHeaders = stripBodyHeaders(headers);
  const upstreamTranslation: UpstreamTranslationMeta = {
    targetApi: 'geminiGenerateContent',
    errorEnvelope: {
      status,
      headers: headersToPlainEntries(headers),
      body: error.kind === 'protocol'
        ? encodeJsonBody(error.error)
        : serializeBufferedHttpResponseBody(error.body),
    },
  };

  if (error.kind === 'protocol') {
    const message = error.error.error.message || `Gemini upstream returned HTTP ${status}.`;
    return {
      response: protocolError(status, openaiErrorBody(message, openAIErrorTypeForStatus(status)), cleanHeaders),
      upstreamTranslation,
    };
  }

  let message = bufferedBodyText(error.body).trim();
  if (error.body.kind === 'json' && isJsonObject(error.body.value) && isJsonObject(error.body.value.error)) {
    const inner = error.body.value.error.message;
    if (typeof inner === 'string' && inner.length > 0) message = inner;
  }
  return {
    response: protocolError(
      status,
      openaiErrorBody(message || `Gemini upstream returned HTTP ${status}.`, openAIErrorTypeForStatus(status)),
      cleanHeaders,
    ),
    upstreamTranslation,
  };
};

export const adaptGeminiStreamToOpenAIImagesResponse = async <
  Op extends 'openaiImagesGenerations' | 'openaiImagesEdits',
>(
  scope: StageScope<GatewayServices>,
  operation: 'generation' | 'edit',
  stream: boolean,
  echoMetadata: OpenAIImageResponseEchoMetadata,
  targetResponse: ProtocolOperationResult<'geminiGenerateContent'>,
): Promise<{
  readonly response: ProtocolOperationResult<Op>;
  readonly upstreamTranslation: UpstreamTranslationMeta;
}> => {
  if (!targetResponse.ok) {
    return translateGeminiErrorToOpenAI(targetResponse.error);
  }

  const { head, body: geminiStream } = targetResponse.value;
  const baseTranslation: UpstreamTranslationMeta = { targetApi: 'geminiGenerateContent' };

  if (!stream) {
    const reader = scope.open(geminiStream);
    const accumulator = createGeminiGenerateContentEventAccumulator();
    let inBandError: GeminiGenerateContentErrorResponse | null = null;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          if (item.error.kind === 'aborted') {
            return {
              response: err({
                kind: 'aborted',
                ...(item.error.reason === undefined ? {} : { reason: item.error.reason }),
              }),
              upstreamTranslation: baseTranslation,
            };
          }
          const cause = operationStreamErrorToError(item.error);
          return {
            response: protocolError(502, openaiErrorBody(cause.message, 'server_error')),
            upstreamTranslation: baseTranslation,
          };
        }
        scope.services.dump?.upstreamFrame(eventFrame(item.value));
        if (isGeminiGenerateContentErrorEvent(item.value)) {
          inBandError = item.value;
          continue;
        }
        accumulator.accept(item.value);
      }
    } finally {
      reader.discard();
    }

    const cleanHeaders = stripBodyHeaders(head.headers);
    if (inBandError !== null) {
      const errorStatus = googleRpcHttpStatusCode(inBandError.error.code);
      return {
        response: protocolError(
          errorStatus,
          openaiErrorBody(inBandError.error.message, openAIErrorTypeForStatus(errorStatus)),
          cleanHeaders,
        ),
        upstreamTranslation: {
          targetApi: 'geminiGenerateContent',
          errorEnvelope: {
            status: errorStatus,
            headers: headersToPlainEntries(head.headers),
            body: encodeJsonBody(inBandError),
          },
        },
      };
    }

    const translated = openAIImagesResultFromGeminiResponse(accumulator.result(), echoMetadata);
    if (!translated.ok) {
      return {
        response: protocolError(502, openaiErrorBody(translated.message, 'server_error'), cleanHeaders),
        upstreamTranslation: baseTranslation,
      };
    }
    return {
      response: operationOk({ status: head.status, headers: cleanHeaders }, translated.value),
      upstreamTranslation: baseTranslation,
    };
  }

  // Capture only scalar echo metadata fields and `geminiStream` inside the
  // stream producer so upstream request payloads stay eligible for GC.
  const echoBackground = echoMetadata.background;
  const echoOutputFormat = echoMetadata.outputFormat;
  const echoSize = echoMetadata.size;
  const echoQuality = echoMetadata.quality;

  const translatedStream: Stream<OpenAIImagesStreamItem, OperationStreamError> = createStream(
    scope,
    producer => (async function* (): AsyncGenerator<Result<OpenAIImagesStreamItem, OperationStreamError>> {
      const reader = producer.open(geminiStream);
      const accumulator = createGeminiGenerateContentEventAccumulator();
      let inBandError: GeminiGenerateContentErrorResponse | null = null;
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          producer.services.dump?.upstreamFrame(eventFrame(item.value));
          if (isGeminiGenerateContentErrorEvent(item.value)) {
            inBandError = item.value;
            continue;
          }
          accumulator.accept(item.value);
        }
      } finally {
        reader.discard();
      }

      if (producer.signal.aborted) return;
      if (inBandError !== null) {
        const errorStatus = googleRpcHttpStatusCode(inBandError.error.code);
        yield ok(openAIStreamErrorItem(errorStatus, inBandError.error.message));
        return;
      }

      const echo: OpenAIImageResponseEchoMetadata = {
        ...(echoBackground !== undefined ? { background: echoBackground } : {}),
        ...(echoOutputFormat !== undefined ? { outputFormat: echoOutputFormat } : {}),
        ...(echoSize !== undefined ? { size: echoSize } : {}),
        ...(echoQuality !== undefined ? { quality: echoQuality } : {}),
      };
      const result = openAIImagesResultFromGeminiResponse(accumulator.result(), echo);
      if (!result.ok) {
        yield ok(openAIStreamErrorItem(502, result.message));
        return;
      }
      const completed = openAIImagesCompletedItemFromResult(operation, result.value);
      if (!completed.ok) {
        yield ok(openAIStreamErrorItem(502, completed.message));
        return;
      }
      yield ok(completed.value);
    })(),
    { moveResources: [geminiStream] },
  );

  return {
    response: operationOk(head, translatedStream),
    upstreamTranslation: baseTranslation,
  };
};
