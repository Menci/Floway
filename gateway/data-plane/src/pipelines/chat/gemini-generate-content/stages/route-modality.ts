import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  adaptImageTargetToStream,
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../../image/common/index.ts';
import { prepareOpenAIImagesEditsUploadFromInline } from '../../../image/openai-images/lib/edit-images.ts';
import { createOpenAIImagesStreamCollector } from '../../../image/openai-images/lib/image-collector.ts';
import {
  geminiGenerateContentGatewayError,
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
  type GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import {
  canonicalImageRequestFromGeminiGenerateContent,
  canonicalImageResponseFromOpenAIImages,
  geminiGenerateContentResultFromCanonicalImage,
  openAIImagesEditsRequestFromCanonicalImage,
  openAIImagesGenerationsPayloadFromCanonicalImage,
  translateOpenAIImagesErrorToGeminiGenerateContent,
} from '@floway-dev/translate/images';
import type {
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

    const parsed = canonicalImageRequestFromGeminiGenerateContent(req.payload);
    if (!parsed.ok) {
      return { response: geminiGenerateContentGatewayError(400, parsed.message) };
    }

    const prompt = await resolvePromptSegments(parsed.value.promptSegments, scope.services.fileStore);
    if (prompt.length === 0) {
      return { response: geminiGenerateContentGatewayError(400, 'Image generation requires a non-empty text prompt.') };
    }

    const modelVersion = req.model.id;
    const adaptOpenAIImagesResult = (
      api: 'openaiImagesGenerations' | 'openaiImagesEdits',
      targetResponse: ProtocolOperationResult<'openaiImagesGenerations'> | ProtocolOperationResult<'openaiImagesEdits'>,
    ) => adaptImageTargetToStream(scope, {
      targetApi: api,
      targetResponse,
      decodeScalar: canonicalImageResponseFromOpenAIImages,
      createCollector: createOpenAIImagesStreamCollector,
      dumpFrameEvent: item => item.event,
      encodeStreamItem: response => geminiGenerateContentResultFromCanonicalImage(response, modelVersion),
      translateError: translateOpenAIImagesErrorToGeminiGenerateContent,
      renderStreamError: (status, message) => geminiGenerateContentRpcErrorPayload(status, message),
    });

    if (targetApi === 'openaiImagesGenerations') {
      const targetPayload = openAIImagesGenerationsPayloadFromCanonicalImage(parsed.value.request, prompt);
      const targetRes = await scope.to.openaiImagesGenerations({ ...req, payload: targetPayload });
      return { ...targetRes, ...adaptOpenAIImagesResult(targetApi, targetRes.response) };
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

    const targetPayload = openAIImagesEditsRequestFromCanonicalImage(parsed.value.request, prompt, uploadedImages);
    const targetRes = await scope.to.openaiImagesEdits({ ...req, payload: targetPayload });
    return { ...targetRes, ...adaptOpenAIImagesResult(targetApi, targetRes.response) };
  },
});
