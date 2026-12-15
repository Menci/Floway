import {
  bufferedBodyText,
  protocolError,
  serializeBufferedHttpResponseBody,
  translatedResponseEdge,
  type GatewayServices,
  type UpstreamTranslationMeta,
} from '../../../common/index.ts';
import {
  prepareUploadedImageFromGeminiInline,
  resolveGeminiPromptSegments,
} from '../../../image/openai-images/lib/image-io.ts';
import {
  geminiGenerateContentGatewayError,
  geminiGenerateContentRpcErrorPayload,
} from '../lib/errors.ts';
import {
  createStream,
  defineBranch,
  deleteHeader,
  err,
  headersToPlainEntries,
  isStream,
  ok,
  required,
  service,
  type Err,
  type Result,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  encodeJsonBody,
  eventFrame,
  isJsonObject,
  type OpenAIErrorBodyEx,
  type TextValue,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentErrorResponse,
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  isOpenAIImagesCompletedEvent,
  isOpenAIImagesErrorEvent,
  type OpenAIImagesEditsRequest,
  type OpenAIImagesGenerationsPayload,
  type OpenAIImagesResultEx,
  type OpenAIImagesStreamItem,
  type OpenAIImagesUsageEx,
} from '@floway-dev/protocols/openai-images';
import {
  buildOpenAIImagesEditsFromExtracted,
  buildOpenAIImagesGenerationsFromExtracted,
  extractGeminiImageRequest,
  geminiResponseFromOpenAIImagesResult,
} from '@floway-dev/translate/images';
import {
  operationOk,
  type OperationError,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

type OpenAIImagesTargetApi = 'openaiImagesGenerations' | 'openaiImagesEdits';

const translateOpenAIImagesErrorToGemini = (
  targetApi: OpenAIImagesTargetApi,
  error: OperationError<OpenAIErrorBodyEx>,
): {
  readonly response: Err<OperationError<GeminiGenerateContentErrorResponse>>;
  readonly upstreamTranslation: UpstreamTranslationMeta;
} => {
  if (error.kind === 'transport' || error.kind === 'aborted') {
    return {
      response: err(error),
      upstreamTranslation: { targetApi },
    };
  }
  const { status, headers } = error.head;
  const cleanHeaders = deleteHeader(deleteHeader(headers, 'content-type'), 'content-length');
  const upstreamTranslation: UpstreamTranslationMeta = {
    targetApi,
    errorEnvelope: {
      status,
      headers: headersToPlainEntries(headers),
      body: error.kind === 'protocol'
        ? encodeJsonBody(error.error)
        : serializeBufferedHttpResponseBody(error.body),
    },
  };
  if (error.kind === 'protocol') {
    const message = error.error.error.message || `Image generation upstream returned HTTP ${status}.`;
    return {
      response: protocolError(status, geminiGenerateContentRpcErrorPayload(status, message), cleanHeaders),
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
      geminiGenerateContentRpcErrorPayload(status, message || `Image generation upstream returned HTTP ${status}.`),
      cleanHeaders,
    ),
    upstreamTranslation,
  };
};

const geminiEventFromImagesResult = (
  result: OpenAIImagesResultEx,
  modelVersion: string,
): GeminiGenerateContentStreamEvent => {
  const translated = geminiResponseFromOpenAIImagesResult(result, modelVersion);
  if (!translated.ok) {
    return geminiGenerateContentRpcErrorPayload(502, translated.message);
  }
  return translated.value;
};

const openAIImagesBodyToGeminiStream = (
  scope: StageScope<GatewayServices>,
  body: OpenAIImagesResultEx | Stream<OpenAIImagesStreamItem, OperationStreamError>,
  modelVersion: string,
): Stream<GeminiGenerateContentStreamEvent, OperationStreamError> => {
  if (!isStream(body)) {
    const event = geminiEventFromImagesResult(body, modelVersion);
    return createStream(scope, () => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
      yield ok(event);
    })());
  }

  return createStream(scope, producer => (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
    const reader = producer.open(body);
    let finalB64: string | undefined;
    let outputFormat: string | undefined;
    let usage: OpenAIImagesUsageEx | undefined;
    let streamErrorEvent: GeminiGenerateContentErrorResponse | undefined;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        const { event } = item.value;
        producer.services.dump?.upstreamFrame(eventFrame(event));
        if (isOpenAIImagesCompletedEvent(event)) {
          if (typeof event.b64_json === 'string') finalB64 = event.b64_json;
          if (typeof event.output_format === 'string') outputFormat = event.output_format;
          if (isJsonObject(event.usage)) usage = event.usage as OpenAIImagesUsageEx;
        } else if (isOpenAIImagesErrorEvent(event)) {
          const errObj = isJsonObject(event.error) ? event.error : undefined;
          const message = typeof errObj?.message === 'string'
            ? errObj.message
            : 'Image generation upstream stream reported an error.';
          streamErrorEvent = geminiGenerateContentRpcErrorPayload(502, message);
        }
      }
    } finally {
      reader.discard();
    }

    if (producer.signal.aborted) return;
    if (streamErrorEvent !== undefined) {
      yield ok(streamErrorEvent);
      return;
    }
    if (finalB64 === undefined) {
      yield ok(geminiGenerateContentRpcErrorPayload(502, 'Image upstream stream ended without a completed image.'));
      return;
    }
    yield ok(geminiEventFromImagesResult({
      created: Math.floor(Date.now() / 1000),
      data: [{ b64_json: finalB64 }],
      ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
      ...(usage !== undefined ? { usage } : {}),
    }, modelVersion));
  })(), { moveResources: [body] });
};

// Splits `chat`-kind candidates from `image`-kind candidates immediately below
// `runFailoverStage` so chat-only stages (affinity projection/egress, hosted
// tool shims, thought suppression) run solely on chat candidates.
export const routeGeminiGenerateContentModalityStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-modality',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
  },
  to: {
    chat: {},
    openaiImagesGenerations: {
      request: {
        provides: {
          payload: required<OpenAIImagesGenerationsPayload>(),
        },
      },
      response: translatedResponseEdge<'geminiGenerateContent', 'openaiImagesGenerations'>(),
    },
    openaiImagesEdits: {
      request: {
        provides: {
          payload: required<OpenAIImagesEditsRequest>(),
        },
      },
      response: translatedResponseEdge<'geminiGenerateContent', 'openaiImagesEdits'>(),
    },
  },
  execute: async (req, scope) => {
    if (req.model.kind !== 'image') {
      return await scope.to.chat(req);
    }

    const extracted = extractGeminiImageRequest(req.payload);
    if (!extracted.ok) {
      return { response: geminiGenerateContentGatewayError(400, extracted.message) };
    }

    const prompt = await resolveGeminiPromptSegments(extracted.value.textSegments, scope.services.fileStore);
    if (prompt.length === 0) {
      return { response: geminiGenerateContentGatewayError(400, 'Image generation requires a non-empty text prompt.') };
    }

    if (extracted.value.inputImages.length === 0) {
      const targetPayload = buildOpenAIImagesGenerationsFromExtracted(extracted.value, prompt);
      const targetRes = await scope.to.openaiImagesGenerations({ ...req, payload: targetPayload });
      if (!targetRes.response.ok) {
        return {
          ...targetRes,
          ...translateOpenAIImagesErrorToGemini('openaiImagesGenerations', targetRes.response.error),
        };
      }
      const { head, body } = targetRes.response.value;
      return {
        ...targetRes,
        response: operationOk(head, openAIImagesBodyToGeminiStream(scope, body, req.model.id)),
        upstreamTranslation: { targetApi: 'openaiImagesGenerations' },
      };
    }

    let uploadedImages: UploadedFile[];
    try {
      uploadedImages = await Promise.all(
        extracted.value.inputImages.map((image, index) =>
          prepareUploadedImageFromGeminiInline(image, index, scope.services)),
      );
    } catch (error) {
      return {
        response: geminiGenerateContentGatewayError(
          400,
          `Failed to decode input image: ${error instanceof Error ? error.message : String(error)}`,
        ),
      };
    }

    const targetPayload = buildOpenAIImagesEditsFromExtracted(extracted.value, prompt, uploadedImages);
    const targetRes = await scope.to.openaiImagesEdits({ ...req, payload: targetPayload });
    if (!targetRes.response.ok) {
      return {
        ...targetRes,
        ...translateOpenAIImagesErrorToGemini('openaiImagesEdits', targetRes.response.error),
      };
    }
    const { head, body } = targetRes.response.value;
    return {
      ...targetRes,
      response: operationOk(head, openAIImagesBodyToGeminiStream(scope, body, req.model.id)),
      upstreamTranslation: { targetApi: 'openaiImagesEdits' },
    };
  },
});
