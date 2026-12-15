import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { localApiError } from '../../../common/lib/openai-errors.ts';
import { adaptGeminiStreamToOpenAIImagesResponse } from '../lib/gemini-adapter.ts';
import { resolveOpenAIImagesEditsSourcesToGemini } from '../lib/image-io.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import {
  buildGeminiPayloadFromOpenAIImagesEdits,
  translateOpenAIImagesGenerationsToGemini,
  validateOpenAIImagesEditsForGemini,
} from '@floway-dev/translate/images';
import type {
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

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
    if (req.model.endpoints.openaiImagesGenerations !== undefined) {
      return await scope.to.self(req);
    }

    const translated = translateOpenAIImagesGenerationsToGemini(req.payload);
    if (!translated.ok) {
      return { response: localApiError(400, translated.message) };
    }

    const targetRes = await scope.to.geminiGenerateContent({
      ...req,
      payload: translated.value.payload,
    });
    return await adaptGeminiStreamToOpenAIImagesResponse<'openaiImagesGenerations'>(
      scope,
      'generation',
      translated.value.stream,
      translated.value.echoMetadata,
      targetRes.response,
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
    if (req.model.endpoints.openaiImagesEdits !== undefined) {
      return await scope.to.self(req);
    }

    const validated = validateOpenAIImagesEditsForGemini(req.payload);
    if (!validated.ok) {
      return { response: localApiError(400, validated.message) };
    }

    const resolved = await resolveOpenAIImagesEditsSourcesToGemini(
      req.payload.images,
      scope.services,
      scope.signal,
    );
    if (!resolved.ok) {
      return { response: localApiError(400, resolved.message) };
    }

    const translated = buildGeminiPayloadFromOpenAIImagesEdits(validated.value, resolved.images);
    const targetRes = await scope.to.geminiGenerateContent({
      ...req,
      payload: translated.payload,
    });
    return await adaptGeminiStreamToOpenAIImagesResponse<'openaiImagesEdits'>(
      scope,
      'edit',
      translated.stream,
      translated.echoMetadata,
      targetRes.response,
    );
  },
});
