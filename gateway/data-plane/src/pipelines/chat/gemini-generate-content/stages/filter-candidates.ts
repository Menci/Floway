import type { GatewayServices } from '../../../common/index.ts';
import { geminiGenerateContentGatewayError } from '../lib/errors.ts';
import { geminiGenerateContentTargetPicker } from '../lib/shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  geminiGenerateContentWantsImageOutput,
  hasGeminiGenerateContentInlineInputImages,
  type GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const filterGeminiGenerateContentCandidatesStage = defineStep({
  name: 'gateway:gemini-generate-content:filter-candidates',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidates: required<readonly GatewayModelCandidate[]>(),
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
    provides: {
      candidates: required<readonly GatewayModelCandidate[]>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
  },
  execute: async (req, scope) => {
    const viable = req.candidates.filter(candidate =>
      geminiGenerateContentTargetPicker.canServe(candidate.model, req.payload));

    if (viable.length === 0) {
      scope.services.dump?.error('gateway');
      const resolvedId = req.candidates[0]!.model.id;
      if (!geminiGenerateContentWantsImageOutput(req.payload)) {
        return {
          response: geminiGenerateContentGatewayError(
            400,
            `Model ${resolvedId} is an image generation model; set generationConfig.responseModalities to include "IMAGE".`,
          ),
        };
      }
      const needsEdit = hasGeminiGenerateContentInlineInputImages(req.payload);
      return {
        response: geminiGenerateContentGatewayError(
          400,
          needsEdit
            ? `Model ${resolvedId} does not support image editing via the Gemini generateContent endpoint.`
            : `Model ${resolvedId} does not support image generation via the Gemini generateContent endpoint.`,
        ),
      };
    }

    return await scope.next({
      ...req,
      candidates: viable,
    });
  },
});
