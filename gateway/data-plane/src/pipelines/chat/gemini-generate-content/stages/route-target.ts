import type { GatewayServices } from '../../../common/index.ts';
import {
  chatTranslatedResponseEdge,
  executePairwiseTranslation,
} from '../../common/index.ts';
import { geminiGenerateContentInputError } from '../lib/errors.ts';
import {
  buildGeminiImageGenerationRequest,
  geminiImageInputError,
  openAIImagesBodyToGeminiStream,
  translateOpenAIImagesErrorToGemini,
} from '../lib/image-generation.ts';
import { geminiGenerateContentGenerateTargetPicker } from '../lib/shape.ts';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayloadEx } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAIImagesEditsRequest,
  OpenAIImagesGenerationsPayload,
} from '@floway-dev/protocols/openai-images';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIChatCompletions,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';
import {
  operationOk,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const routeGeminiGenerateContentTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayloadEx<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
  },
  to: {
    self: {},
    openaiChatCompletions: {
      request: {
        provides: {
          payload: required<OpenAIChatCompletionsPayloadEx<TextValue>>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiChatCompletions'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiResponses'>(),
    },
    openaiImagesGenerations: {
      request: {
        provides: {
          payload: required<OpenAIImagesGenerationsPayload>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiImagesGenerations'>(),
    },
    openaiImagesEdits: {
      request: {
        provides: {
          payload: required<OpenAIImagesEditsRequest>(),
        },
      },
      response: chatTranslatedResponseEdge<'geminiGenerateContent', 'openaiImagesEdits'>(),
    },
  },
  execute: async (req, scope) => {
    if (req.model.kind === 'image') {
      const built = await buildGeminiImageGenerationRequest(req.payload, scope.services);
      if (!built.ok) {
        return { response: geminiImageInputError(built.message) };
      }

      if (built.kind === 'generate') {
        const targetRes = await scope.to.openaiImagesGenerations({ ...req, payload: built.payload });
        if (!targetRes.response.ok) {
          return {
            ...targetRes,
            response: translateOpenAIImagesErrorToGemini(targetRes.response.error),
          };
        }
        const { head, body } = targetRes.response.value;
        return {
          ...targetRes,
          response: operationOk(head, openAIImagesBodyToGeminiStream(scope, body, req.model.id)),
        };
      }

      const targetRes = await scope.to.openaiImagesEdits({ ...req, payload: built.payload });
      if (!targetRes.response.ok) {
        return {
          ...targetRes,
          response: translateOpenAIImagesErrorToGemini(targetRes.response.error),
        };
      }
      const { head, body } = targetRes.response.value;
      return {
        ...targetRes,
        response: operationOk(head, openAIImagesBodyToGeminiStream(scope, body, req.model.id)),
      };
    }

    const targetApi = geminiGenerateContentGenerateTargetPicker.pick(req.model.endpoints);
    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    if (targetApi === 'openaiChatCompletions') {
      return await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'openaiChatCompletions',
        model: req.model,
        payload: req.payload,
        scope,
        translate: routeGeminiGenerateContentViaOpenAIChatCompletions,
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
      });
    }

    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        sourceApi: 'geminiGenerateContent',
        targetApi: 'anthropicMessages',
        model: req.model,
        payload: req.payload,
        scope,
        translate: routeGeminiGenerateContentViaAnthropicMessages,
        renderInputError: geminiGenerateContentInputError,
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    return await executePairwiseTranslation({
      sourceApi: 'geminiGenerateContent',
      targetApi: 'openaiResponses',
      model: req.model,
      payload: req.payload,
      scope,
      translate: routeGeminiGenerateContentViaOpenAIResponses,
      renderInputError: geminiGenerateContentInputError,
      callTarget: targetPayload => scope.to.openaiResponses({
        ...req,
        payload: targetPayload,
        action: 'generate',
      }),
    });
  },
});
