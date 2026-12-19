import {
  protocolError,
  translatedResponseEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../common/lib/gemini-errors.ts';
import { executeImageResponseTranslation } from '../../../image/common/index.ts';
import { prepareOpenAIImagesEditsUploadFromInline } from '../../../image/openai-images/lib/edit-images.ts';
import { executePairwiseTranslation } from '../../common/index.ts';
import { geminiGenerateContentInputError } from '../lib/errors.ts';
import {
  geminiGenerateContentTargetPicker,
  isGeminiOpenAIImageTarget,
} from '../lib/shape.ts';
import {
  isLazyText,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UploadedFile } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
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
  openAIImagesResultToProtocolFrames,
  parseGeminiGenerateContentImageRequest,
  routeCanonicalImageViaOpenAIImagesEdits,
  routeCanonicalImageViaOpenAIImagesGenerations,
} from '@floway-dev/translate/images';
import type {
  HttpResponseHead,
  OpenAIResponsesAction,
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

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
    geminiRpcErrorPayload(502, 'Image upstream response did not contain inline image data.'),
    head.headers,
  );

export const routeGeminiGenerateContentTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayload<TextValue>>(),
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
      response: translatedResponseEdge<'geminiGenerateContent', 'openaiChatCompletions'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: translatedResponseEdge<'geminiGenerateContent', 'anthropicMessages'>(),
    },
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
          action: required<OpenAIResponsesAction>(),
        },
      },
      response: translatedResponseEdge<'geminiGenerateContent', 'openaiResponses'>(),
    },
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
    const targetApi = geminiGenerateContentTargetPicker.pick(req.model, req.payload);

    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    if (isGeminiOpenAIImageTarget(targetApi)) {
      const parsed = parseGeminiGenerateContentImageRequest(req.payload);
      if (parsed.type === 'input-error') {
        return { response: geminiGenerateContentInputError(parsed) };
      }

      const prompt = await resolvePromptSegments(parsed.value.promptSegments, scope.services.fileStore);
      if (prompt.length === 0) {
        return {
          response: geminiGenerateContentInputError({
            type: 'input-error',
            message: 'Image generation requires a non-empty text prompt.',
            param: 'contents',
          }),
        };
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
        ...executeImageResponseTranslation(scope, {
          sourceApi: 'geminiGenerateContent',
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
        if (item.type === 'input-error') {
          return { response: geminiGenerateContentInputError(item) };
        }
        uploadedImages.push(item.file);
      }

      const trip = routeCanonicalImageViaOpenAIImagesEdits(parsed.value.request, prompt, uploadedImages, { modelVersion });
      const targetRes = await scope.to.openaiImagesEdits({ ...req, payload: trip.target });
      return adaptOpenAIImagesTrip(targetApi, 'edit', trip, targetRes);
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
