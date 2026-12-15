import {
  protocolError,
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  executeImageStreamTranslation,
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../../image/common/index.ts';
import { prepareOpenAIImagesEditsUploadFromInline } from '../../../image/openai-images/lib/edit-images.ts';
import {
  geminiGenerateContentGatewayError,
  geminiGenerateContentInputError,
  geminiGenerateContentRpcErrorPayload,
} from '../lib/errors.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  isLazyText,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
  type UploadedFile,
} from '@floway-dev/protocols/common';
import {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesResultEx,
  OpenAIImagesStreamEvent,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  openAIImagesResultToProtocolFrames,
  parseGeminiGenerateContentImageRequest,
  routeCanonicalImageViaOpenAIImagesEdits,
  routeCanonicalImageViaOpenAIImagesGenerations,
} from '@floway-dev/translate/images';
import type {
  HttpResponseHead,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const geminiImageGenerationTargetPicker = imageTargetPicker(
  'geminiGenerateContent',
  IMAGE_GENERATION_TARGET_PREFERENCE,
);

export const geminiImageEditTargetPicker = imageTargetPicker(
  'geminiGenerateContent',
  IMAGE_EDIT_TARGET_PREFERENCE,
);

const resolvePromptSegments = async (
  segments: readonly TextValue[],
  fileStore: LazyTextBlobStore,
): Promise<string> => {
  const resolved: string[] = [];
  for (const segment of segments) {
    const text = isLazyText(segment)
      ? await unspillLazyText(segment, fileStore)
      : segment;
    const trimmed = text.trim();
    if (trimmed.length > 0) resolved.push(trimmed);
  }
  return resolved.join('\n\n').trim();
};

const emptyScalarImageError = (head: HttpResponseHead) =>
  protocolError(
    502,
    geminiGenerateContentRpcErrorPayload(502, 'Image upstream response did not contain inline image data.'),
    head.headers,
  );

// Routes Gemini GenerateContent candidates directly below `runFailoverStage`
// using the image target pickers so chat-only stages (affinity projection,
// hosted tool shims, thought suppression) run solely on chat/native candidates.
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
    if (!geminiGenerateContentWantsImageOutput(req.payload)) {
      return await scope.to.chat(req);
    }

    const picker = hasGeminiGenerateContentInlineInputImages(req.payload)
      ? geminiImageEditTargetPicker
      : geminiImageGenerationTargetPicker;
    const targetApi = picker.pick(req.model);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.chat(req);
    }

    const parsed = parseGeminiGenerateContentImageRequest(req.payload);
    if (parsed.type === 'input-error') {
      return { response: geminiGenerateContentInputError(parsed) };
    }

    const prompt = await resolvePromptSegments(parsed.value.promptSegments, scope.services.fileStore);
    if (prompt.length === 0) {
      return { response: geminiGenerateContentGatewayError(400, 'Image generation requires a non-empty text prompt.') };
    }

    const modelVersion = req.model.id;
    const adaptOpenAIImagesTrip = <TTargetRes extends {
      readonly response: ProtocolOperationResult<'openaiImagesGenerations'> | ProtocolOperationResult<'openaiImagesEdits'>;
    }>(
      api: 'openaiImagesGenerations' | 'openaiImagesEdits',
      operation: 'generate' | 'edit',
      trip: ReturnType<typeof routeCanonicalImageViaOpenAIImagesGenerations> | ReturnType<typeof routeCanonicalImageViaOpenAIImagesEdits>,
      targetRes: TTargetRes,
    ) => ({
      ...targetRes,
      ...executeImageStreamTranslation<
        OpenAIImagesResultEx,
        OpenAIImagesStreamItem,
        OpenAIImagesStreamEvent,
        GeminiGenerateContentStreamEvent,
        GeminiGenerateContentStreamEvent,
        GeminiGenerateContentErrorResponse
      >(scope, {
        targetApi: api,
        trip,
        targetResponse: targetRes.response,
        scalarToFrames: scalar => openAIImagesResultToProtocolFrames(scalar, operation),
        renderEmptyScalarError: emptyScalarImageError,
        unwrapTargetEvent: item => item.event,
        wrapSourceEvent: event => event,
      }),
    });

    if (targetApi === 'openaiImagesGenerations') {
      const trip = routeCanonicalImageViaOpenAIImagesGenerations(parsed.value.request, prompt, { modelVersion });
      const targetRes = await scope.to.openaiImagesGenerations({ ...req, payload: trip.target });
      return adaptOpenAIImagesTrip(targetApi, 'generate', trip, targetRes);
    }

    const prepared = await Promise.all(
      parsed.value.inputImages.map((image, index) =>
        prepareOpenAIImagesEditsUploadFromInline(image, index, scope.services)),
    );
    const uploadedImages: UploadedFile[] = [];
    for (const item of prepared) {
      if (!item.ok) {
        return { response: geminiGenerateContentGatewayError(400, item.message) };
      }
      uploadedImages.push(item.file);
    }

    const trip = routeCanonicalImageViaOpenAIImagesEdits(parsed.value.request, prompt, uploadedImages, { modelVersion });
    const targetRes = await scope.to.openaiImagesEdits({ ...req, payload: trip.target });
    return adaptOpenAIImagesTrip(targetApi, 'edit', trip, targetRes);
  },
});
