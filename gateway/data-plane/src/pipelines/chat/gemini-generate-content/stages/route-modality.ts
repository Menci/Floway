import {
  protocolError,
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  adaptImageTargetToProtocolStream,
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
  preferNativeImageTarget,
  prepareUploadedImageFromInline,
  resolvePromptSegments,
  translateImageUpstreamError,
} from '../../../image/common/index.ts';
import { createOpenAIImagesStreamCollector } from '../../../image/openai-images/lib/image-collector.ts';
import {
  geminiGenerateContentGatewayError,
  geminiGenerateContentRpcErrorPayload,
} from '../lib/errors.ts';
import {
  defineBranch,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type {
  TextValue,
  UploadedFile,
} from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesResultEx,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  canonicalImageRequestFromGemini,
  canonicalImageResponseFromOpenAIImages,
  geminiResponseFromCanonicalImageResponse,
  openAIImagesEditsRequestFromCanonical,
  openAIImagesGenerationsPayloadFromCanonical,
} from '@floway-dev/translate/images';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const geminiImageGenerationTargetPicker = imageTargetPicker(
  preferNativeImageTarget('geminiGenerateContent', IMAGE_GENERATION_TARGET_PREFERENCE),
  { nativeTarget: 'geminiGenerateContent' },
);

export const geminiImageEditTargetPicker = imageTargetPicker(
  preferNativeImageTarget('geminiGenerateContent', IMAGE_EDIT_TARGET_PREFERENCE),
  { nativeTarget: 'geminiGenerateContent' },
);

const renderGeminiImageProtocolError = (status: number, message: string, headers: HttpHeaders) =>
  protocolError(status, geminiGenerateContentRpcErrorPayload(status, message), headers);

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

    const canonical = canonicalImageRequestFromGemini(req.payload);
    if (!canonical.ok) {
      return { response: geminiGenerateContentGatewayError(400, canonical.message) };
    }

    const prompt = await resolvePromptSegments(canonical.value.promptSegments, scope.services.fileStore);
    if (prompt.length === 0) {
      return { response: geminiGenerateContentGatewayError(400, 'Image generation requires a non-empty text prompt.') };
    }

    const modelVersion = req.model.id;
    const adaptOpenAIImagesBody = (
      body: Parameters<typeof adaptImageTargetToProtocolStream<OpenAIImagesResultEx, OpenAIImagesStreamItem, GeminiGenerateContentStreamEvent>>[1]['body'],
    ) => adaptImageTargetToProtocolStream<OpenAIImagesResultEx, OpenAIImagesStreamItem, GeminiGenerateContentStreamEvent>(
      scope,
      {
        body,
        decodeScalar: canonicalImageResponseFromOpenAIImages,
        createCollector: createOpenAIImagesStreamCollector,
        dumpFrameEvent: item => item.event,
        encodeSourceEvent: response => geminiResponseFromCanonicalImageResponse(response, modelVersion),
        renderStreamError: (status, message) => geminiGenerateContentRpcErrorPayload(status, message),
      },
    );

    if (canonical.value.operation === 'generate') {
      const targetPayload = openAIImagesGenerationsPayloadFromCanonical(canonical.value, prompt);
      if (!targetPayload.ok) {
        return { response: geminiGenerateContentGatewayError(400, targetPayload.message) };
      }
      const targetRes = await scope.to.openaiImagesGenerations({ ...req, payload: targetPayload.value });
      if (!targetRes.response.ok) {
        return {
          ...targetRes,
          ...translateImageUpstreamError('openaiImagesGenerations', targetRes.response.error, renderGeminiImageProtocolError),
        };
      }
      const { head, body } = targetRes.response.value;
      return {
        ...targetRes,
        response: operationOk(head, adaptOpenAIImagesBody(body)),
        upstreamTranslation: { targetApi: 'openaiImagesGenerations' },
      };
    }

    let uploadedImages: UploadedFile[];
    try {
      uploadedImages = await Promise.all(
        canonical.value.inputImages.map((image, index) =>
          prepareUploadedImageFromInline(image, index, scope.services)),
      );
    } catch (error) {
      return {
        response: geminiGenerateContentGatewayError(
          400,
          `Failed to decode input image: ${error instanceof Error ? error.message : String(error)}`,
        ),
      };
    }

    const targetPayload = openAIImagesEditsRequestFromCanonical(canonical.value, prompt, uploadedImages);
    if (!targetPayload.ok) {
      return { response: geminiGenerateContentGatewayError(400, targetPayload.message) };
    }
    const targetRes = await scope.to.openaiImagesEdits({ ...req, payload: targetPayload.value });
    if (!targetRes.response.ok) {
      return {
        ...targetRes,
        ...translateImageUpstreamError('openaiImagesEdits', targetRes.response.error, renderGeminiImageProtocolError),
      };
    }
    const { head, body } = targetRes.response.value;
    return {
      ...targetRes,
      response: operationOk(head, adaptOpenAIImagesBody(body)),
      upstreamTranslation: { targetApi: 'openaiImagesEdits' },
    };
  },
});
