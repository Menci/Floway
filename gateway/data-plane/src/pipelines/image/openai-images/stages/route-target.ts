import { createGeminiImageStreamCollector } from '../../../chat/gemini-generate-content/lib/image-collector.ts';
import {
  protocolError,
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import {
  adaptStreamingImageTargetResponse,
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
  preferNativeImageTarget,
  resolveOpenAIImagesEditsSourcesToInline,
  resolvePromptSegments,
} from '../../common/index.ts';
import {
  defineBranch,
  required,
  service,
  type Err,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  openaiErrorBody,
  sseFrame,
  type OpenAIErrorBodyEx,
  type TextValue,
} from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesResultEx,
  OpenAIImagesStreamEvent,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  canonicalImageRequestFromOpenAIImagesEdits,
  canonicalImageRequestFromOpenAIImagesGenerations,
  geminiPayloadFromCanonicalImageRequest,
  openAIImagesCompletedItemFromCanonical,
  openAIImagesResultFromCanonical,
  type CanonicalImageEchoMetadata,
  type CanonicalImageRequest,
  type CanonicalInlineImage,
  type ImageOperation,
} from '@floway-dev/translate/images';
import type {
  OperationError,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const openaiImagesGenerationsTargetPicker = imageTargetPicker(
  preferNativeImageTarget('openaiImagesGenerations', IMAGE_GENERATION_TARGET_PREFERENCE),
  { nativeTarget: 'openaiImagesGenerations' },
);

export const openaiImagesEditsTargetPicker = imageTargetPicker(
  preferNativeImageTarget('openaiImagesEdits', IMAGE_EDIT_TARGET_PREFERENCE),
  { nativeTarget: 'openaiImagesEdits' },
);

const openAIErrorTypeForStatus = (status: number): string => {
  if (status === 400 || status === 404 || status === 422) return 'invalid_request_error';
  if (status === 401) return 'authentication_error';
  if (status === 403) return 'permission_error';
  if (status === 429) return 'rate_limit_error';
  if (status >= 500) return 'server_error';
  return 'api_error';
};

const renderOpenAIImageProtocolError = (
  status: number,
  message: string,
  headers?: HttpHeaders,
): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(status, openaiErrorBody(message, openAIErrorTypeForStatus(status)), headers);

const renderOpenAIImageStreamError = (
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

// Captures only scalar echo metadata fields inside the stream collector factory
// so upstream request payloads stay eligible for GC after stage return.
const createScalarGeminiCollectorFactory = (echo: CanonicalImageEchoMetadata) => {
  const { background, outputFormat, size, quality } = echo;
  return () => createGeminiImageStreamCollector({
    ...(background !== undefined ? { background } : {}),
    ...(outputFormat !== undefined ? { outputFormat } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(quality !== undefined ? { quality } : {}),
  });
};

const dispatchCanonicalImageViaGemini = async (
  scope: Parameters<typeof adaptStreamingImageTargetResponse>[0],
  operation: ImageOperation,
  canonical: CanonicalImageRequest,
  prompt: string,
  resolvedImages: readonly CanonicalInlineImage[],
  callTarget: (payload: GeminiGenerateContentPayload<TextValue>) => Promise<{
    readonly response: ProtocolOperationResult<'geminiGenerateContent'>;
  }>,
) => {
  const targetPayload = geminiPayloadFromCanonicalImageRequest(canonical, prompt, resolvedImages);
  if (!targetPayload.ok) {
    return { response: localApiError(400, targetPayload.message) };
  }
  const targetRes = await callTarget(targetPayload.value);
  return await adaptStreamingImageTargetResponse<
    OpenAIImagesResultEx,
    OpenAIImagesStreamItem,
    OpenAIErrorBodyEx,
    Parameters<ReturnType<typeof createGeminiImageStreamCollector>['accept']>[0]
  >(scope, {
    targetApi: 'geminiGenerateContent',
    stream: canonical.stream,
    targetResponse: targetRes.response,
    createCollector: createScalarGeminiCollectorFactory(canonical.echoMetadata),
    encodeScalar: openAIImagesResultFromCanonical,
    encodeStreamItem: response => openAIImagesCompletedItemFromCanonical(operation, response),
    renderProtocolError: renderOpenAIImageProtocolError,
    renderStreamError: renderOpenAIImageStreamError,
  });
};

export const routeOpenAIImagesGenerationsTargetStage = defineBranch({
  name: 'gateway:openai-images-generations:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIImagesGenerationsPayload>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiImagesGenerations'>>(),
  },
  to: {
    self: {},
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiImagesGenerations', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiImagesGenerationsTargetPicker.pick(req.model);
    if (targetApi === 'openaiImagesGenerations') {
      return await scope.to.self(req);
    }

    const canonical = canonicalImageRequestFromOpenAIImagesGenerations(req.payload);
    if (!canonical.ok) {
      return { response: localApiError(400, canonical.message) };
    }
    const prompt = await resolvePromptSegments(canonical.value.promptSegments, scope.services.fileStore);
    return await dispatchCanonicalImageViaGemini(
      scope,
      'generate',
      canonical.value,
      prompt,
      [],
      payload => scope.to.geminiGenerateContent({ ...req, payload }),
    );
  },
});

export const routeOpenAIImagesEditsTargetStage = defineBranch({
  name: 'gateway:openai-images-edits:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<OpenAIImagesEditsRequest>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiImagesEdits'>>(),
  },
  to: {
    self: {},
    geminiGenerateContent: {
      request: {
        provides: {
          payload: required<GeminiGenerateContentPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'openaiImagesEdits', 'geminiGenerateContent'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = openaiImagesEditsTargetPicker.pick(req.model);
    if (targetApi === 'openaiImagesEdits') {
      return await scope.to.self(req);
    }

    const canonical = canonicalImageRequestFromOpenAIImagesEdits(req.payload);
    if (!canonical.ok) {
      return { response: localApiError(400, canonical.message) };
    }
    // Validate Gemini target constraints (such as mask / n > 1 / response_format)
    // before spending I/O fetching external reference images.
    const prompt = await resolvePromptSegments(canonical.value.promptSegments, scope.services.fileStore);
    const preflight = geminiPayloadFromCanonicalImageRequest(
      { ...canonical.value, operation: 'generate' },
      prompt,
      [],
    );
    if (!preflight.ok) {
      return { response: localApiError(400, preflight.message) };
    }

    const resolved = await resolveOpenAIImagesEditsSourcesToInline(
      req.payload.images,
      scope.services,
      scope.signal,
    );
    if (!resolved.ok) {
      return { response: localApiError(400, resolved.message) };
    }

    return await dispatchCanonicalImageViaGemini(
      scope,
      'edit',
      canonical.value,
      prompt,
      resolved.images,
      payload => scope.to.geminiGenerateContent({ ...req, payload }),
    );
  },
});
