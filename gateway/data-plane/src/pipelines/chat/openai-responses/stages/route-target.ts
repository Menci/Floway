import {
  translationEdge,
  type GatewayServices,
} from '../../../common/index.ts';
import { executePairwiseTranslation } from '../../common/index.ts';
import { openaiResponsesInputError } from '../lib/errors.ts';
import { openaiResponsesTargetPicker } from '../lib/shape.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  routeOpenAIResponsesViaAnthropicMessages,
  routeOpenAIResponsesViaGeminiGenerateContent,
  routeOpenAIResponsesViaOpenAIChatCompletions,
} from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
} from '@floway-dev/upstream';

export const routeOpenAIResponsesTargetStage = defineBranch({
  name: 'gateway:openai-responses:route-target',
  services: service<GatewayServices>(),
  request: {
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  to: {
    self: {},
    anthropicMessages: translationEdge<'openaiResponses', 'anthropicMessages'>({ anthropicBeta: required<readonly string[]>() }),
    geminiGenerateContent: translationEdge<'openaiResponses', 'geminiGenerateContent'>({}),
    openaiChatCompletions: translationEdge<'openaiResponses', 'openaiChatCompletions'>({}),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTargetPicker.pick(req.model);
    if (targetApi === 'openaiResponses') {
      return await scope.to.self(req);
    }

    const translation = {
      sourceApi: 'openaiResponses',
      model: req.model,
      payload: { ...req.payload, stream: true },
      scope,
      renderInputError: openaiResponsesInputError,
    } as const;
    if (targetApi === 'anthropicMessages') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'anthropicMessages',
        translate: routeOpenAIResponsesViaAnthropicMessages,
        callTarget: targetPayload => scope.to.anthropicMessages({
          ...req,
          payload: targetPayload,
          anthropicBeta: [],
        }),
      });
    }

    if (targetApi === 'geminiGenerateContent') {
      return await executePairwiseTranslation({
        ...translation,
        targetApi: 'geminiGenerateContent',
        translate: routeOpenAIResponsesViaGeminiGenerateContent,
        callTarget: targetPayload => scope.to.geminiGenerateContent({ ...req, payload: targetPayload }),
      });
    }

    return await executePairwiseTranslation({
      ...translation,
      targetApi: 'openaiChatCompletions',
      translate: routeOpenAIResponsesViaOpenAIChatCompletions,
      callTarget: targetPayload => scope.to.openaiChatCompletions({ ...req, payload: targetPayload }),
    });
  },
});
