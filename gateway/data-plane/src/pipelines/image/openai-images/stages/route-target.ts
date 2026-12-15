import { createGeminiImageStreamCollector } from '../../../chat/gemini-generate-content/lib/image-collector.ts';
import {
  protocolError,
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import {
  adaptImageStreamTargetToScalar,
  adaptImageTargetToStream,
  IMAGE_EDIT_TARGET_PREFERENCE,
  IMAGE_GENERATION_TARGET_PREFERENCE,
  imageTargetPicker,
} from '../../common/index.ts';
import { resolveOpenAIImagesEditsSourcesToInline } from '../lib/edit-images.ts';
import {
  defineBranch,
  required,
  service,
  type Err,
  type HttpHeaders,
  type StageScope,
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
  OpenAIImagesStreamEvent,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import {
  canonicalImageRequestFromOpenAIImagesEdits,
  canonicalImageRequestFromOpenAIImagesGenerations,
  geminiGenerateContentImageRequestIncompatibility,
  geminiGenerateContentPayloadFromCanonicalImage,
  openAIImagesCompletedItemFromCanonicalImage,
  openAIImagesResultFromCanonicalImage,
  translateGeminiGenerateContentErrorToOpenAIImages,
  type CanonicalImageRequest,
  type CanonicalImageResponse,
  type CanonicalInlineImage,
  type ImageOperation,
  type OpenAIImagesResponseEcho,
} from '@floway-dev/translate/images';
import type {
  OperationError,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const openaiImagesGenerationsTargetPicker = imageTargetPicker(
  'openaiImagesGenerations',
  IMAGE_GENERATION_TARGET_PREFERENCE,
);

export const openaiImagesEditsTargetPicker = imageTargetPicker(
  'openaiImagesEdits',
  IMAGE_EDIT_TARGET_PREFERENCE,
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

// Captures only scalar echo fields inside streaming closures so inbound request
// payloads stay eligible for GC after stage return.
const createScalarOpenAIStreamEncoder = (
  operation: ImageOperation,
  echo: OpenAIImagesResponseEcho,
) => {
  const { background, outputFormat, size, quality } = echo;
  const capturedEcho: OpenAIImagesResponseEcho = {
    ...(background !== undefined ? { background } : {}),
    ...(outputFormat !== undefined ? { outputFormat } : {}),
    ...(size !== undefined ? { size } : {}),
    ...(quality !== undefined ? { quality } : {}),
  };
  return (response: CanonicalImageResponse) =>
    openAIImagesCompletedItemFromCanonicalImage(operation, response, capturedEcho);
};

const dispatchCanonicalImageViaGemini = async <
  TTargetRes extends { readonly response: ProtocolOperationResult<'geminiGenerateContent'> },
>(
  scope: StageScope<GatewayServices>,
  operation: ImageOperation,
  request: CanonicalImageRequest,
  prompt: string,
  stream: boolean,
  echo: OpenAIImagesResponseEcho,
  resolvedImages: readonly CanonicalInlineImage[],
  callTarget: (payload: GeminiGenerateContentPayload<TextValue>) => Promise<TTargetRes>,
) => {
  const targetPayload = geminiGenerateContentPayloadFromCanonicalImage(request, prompt, resolvedImages);
  if (!targetPayload.ok) {
    return { response: localApiError(400, targetPayload.message) };
  }
  const targetRes = await callTarget(targetPayload.value);
  if (stream) {
    return {
      ...targetRes,
      ...adaptImageTargetToStream(scope, {
        targetApi: 'geminiGenerateContent',
        targetResponse: targetRes.response,
        createCollector: createGeminiImageStreamCollector,
        encodeStreamItem: createScalarOpenAIStreamEncoder(operation, echo),
        translateError: translateGeminiGenerateContentErrorToOpenAIImages,
        renderStreamError: renderOpenAIImageStreamError,
      }),
    };
  }
  return {
    ...targetRes,
    ...await adaptImageStreamTargetToScalar(scope, {
      targetApi: 'geminiGenerateContent',
      targetResponse: targetRes.response,
      createCollector: createGeminiImageStreamCollector,
      encodeScalar: response => openAIImagesResultFromCanonicalImage(response, echo),
      translateError: translateGeminiGenerateContentErrorToOpenAIImages,
      renderProtocolError: renderOpenAIImageProtocolError,
    }),
  };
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

    const parsed = canonicalImageRequestFromOpenAIImagesGenerations(req.payload);
    if (!parsed.ok) {
      return { response: localApiError(400, parsed.message) };
    }
    return await dispatchCanonicalImageViaGemini(
      scope,
      'generate',
      parsed.value.request,
      parsed.value.prompt,
      parsed.value.stream,
      parsed.value.echo,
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

    const parsed = canonicalImageRequestFromOpenAIImagesEdits(req.payload);
    if (!parsed.ok) {
      return { response: localApiError(400, parsed.message) };
    }
    // Reject static Gemini incompatibilities (mask, n > 1, response_format=url)
    // before spending I/O fetching external reference images.
    const incompatibility = geminiGenerateContentImageRequestIncompatibility(parsed.value.request);
    if (incompatibility !== null) {
      return { response: localApiError(400, incompatibility) };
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
      parsed.value.request,
      parsed.value.prompt,
      parsed.value.stream,
      parsed.value.echo,
      resolved.images,
      payload => scope.to.geminiGenerateContent({ ...req, payload }),
    );
  },
});
