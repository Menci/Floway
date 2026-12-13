import type { GatewayServices } from '../../../common/index.ts';
import { geminiGenerateContentGatewayError } from '../lib/errors.ts';
import { wantsGeminiImageOutput } from '../lib/hosted-tools.ts';
import { hasGeminiInlineInputImages } from '../lib/image-generation.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

// Narrows resolved `[chat, image]` candidates to match the request's requested
// output modality:
// - When `responseModalities` requests `IMAGE`, retain native Gemini chat
//   candidates and image candidates whose endpoint matches generate vs edit.
// - Otherwise retain only chat candidates so text requests never dispatch to
//   an image-only model.
export const filterGeminiGenerateContentModalityCandidatesStage = defineStep({
  name: 'gateway:gemini-generate-content:filter-modality-candidates',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
    },
    provides: {
      candidates: required<readonly GatewayModelCandidate[]>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
  },
  execute: async (req, scope) => {
    const wantsImage = wantsGeminiImageOutput(req.payload);
    if (!wantsImage) {
      const chatOnly = req.candidates.filter(candidate => candidate.model.kind === 'chat');
      if (chatOnly.length === 0) {
        scope.services.dump?.error('gateway');
        const modelId = req.candidates[0]?.model.id ?? 'requested model';
        return {
          response: geminiGenerateContentGatewayError(
            400,
            `Model ${modelId} is an image generation model; set generationConfig.responseModalities to include "IMAGE".`,
          ),
        };
      }
      return await scope.next(chatOnly.length === req.candidates.length ? req : { ...req, candidates: chatOnly });
    }

    const needsEdit = hasGeminiInlineInputImages(req.payload);
    const imageCapable = req.candidates.filter(candidate => {
      if (candidate.model.kind === 'chat') {
        return candidate.model.endpoints.geminiGenerateContent !== undefined;
      }
      return needsEdit
        ? candidate.model.endpoints.openaiImagesEdits !== undefined
        : candidate.model.endpoints.openaiImagesGenerations !== undefined;
    });

    if (imageCapable.length === 0) {
      scope.services.dump?.error('gateway');
      const modelId = req.candidates[0]?.model.id ?? 'requested model';
      return {
        response: geminiGenerateContentGatewayError(
          400,
          needsEdit
            ? `Model ${modelId} does not support image editing via the Gemini generateContent endpoint.`
            : `Model ${modelId} does not support image generation via the Gemini generateContent endpoint.`,
        ),
      };
    }

    return await scope.next(imageCapable.length === req.candidates.length ? req : { ...req, candidates: imageCapable });
  },
});
