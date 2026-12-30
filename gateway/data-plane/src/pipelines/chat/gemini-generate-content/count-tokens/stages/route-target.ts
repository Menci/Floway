import {
  translatedResponseEdge,
  type GatewayServices,
} from '../../../../common/index.ts';
import { geminiRpcErrorPayload } from '../../../../common/lib/gemini-errors.ts';
import {
  countTokensTargetPicker,
  executeTranslatedCountTokens,
} from '../../../common/index.ts';
import { geminiGenerateContentInputError } from '../../lib/errors.ts';
import { rewriteGeminiGenerateContentHostedToolsPayload } from '../../stages/run-hosted-tools/index.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineBranch,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  toAnthropicMessagesCountTokensPayloadShape,
  type AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';
import type {
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  toOpenAIResponsesInputTokensPayloadShape,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  routeGeminiGenerateContentViaAnthropicMessages,
  routeGeminiGenerateContentViaOpenAIResponses,
} from '@floway-dev/translate';
import type {
  ProtocolOperationResult,
  UpstreamModel,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const geminiGenerateContentCountTokensTargetPicker = countTokensTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
  'openaiResponses',
], 'geminiGenerateContentTargetProtocol');

const invalidCountResponseError = (message: string) => geminiRpcErrorPayload(502, message);

const encodeGeminiCountTokens = (totalTokens: number): GeminiGenerateContentCountTokensResult => ({
  totalTokens,
});

export const routeGeminiGenerateContentCountTokensTargetStage = defineBranch({
  name: 'gateway:gemini-generate-content-count-tokens:route-target',
  services: service<GatewayServices>(),
  request: {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<GeminiGenerateContentPayload<TextValue>>(),
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContentCountTokens'>>(),
  },
  to: {
    self: {},
    openaiResponses: {
      request: {
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        },
      },
      response: translatedResponseEdge<'geminiGenerateContentCountTokens', 'openaiResponsesInputTokens'>(),
    },
    anthropicMessages: {
      request: {
        provides: {
          payload: required<AnthropicMessagesPayload<TextValue>>(),
          anthropicBeta: required<readonly string[]>(),
        },
      },
      response: translatedResponseEdge<'geminiGenerateContentCountTokens', 'anthropicMessagesCountTokens'>(),
    },
  },
  execute: async (req, scope) => {
    const targetApi = geminiGenerateContentCountTokensTargetPicker.pick(req.upstream.kind, req.model);

    if (targetApi === 'geminiGenerateContent') {
      return await scope.to.self(req);
    }

    const rewritten = await rewriteGeminiGenerateContentHostedToolsPayload(req.payload, req.model, targetApi, scope.services);
    if (!rewritten.ok) {
      return { response: rewritten };
    }

    if (targetApi === 'openaiResponses') {
      return await executeTranslatedCountTokens({
        targetApi: 'openaiResponses',
        model: req.model,
        scope,
        translate: options => routeGeminiGenerateContentViaOpenAIResponses(rewritten.value, options),
        renderInputError: geminiGenerateContentInputError,
        callTarget: async target => await scope.to.openaiResponses({
          ...req,
          payload: toOpenAIResponsesInputTokensPayloadShape(target),
        }),
        invalidResponseError: invalidCountResponseError,
        encodeCount: encodeGeminiCountTokens,
      });
    }

    return await executeTranslatedCountTokens({
      targetApi: 'anthropicMessages',
      model: req.model,
      scope,
      translate: options => routeGeminiGenerateContentViaAnthropicMessages(rewritten.value, options),
      renderInputError: geminiGenerateContentInputError,
      callTarget: async target => await scope.to.anthropicMessages({
        ...req,
        payload: toAnthropicMessagesCountTokensPayloadShape(target),
        anthropicBeta: [],
      }),
      fallbackErrorBody: geminiRpcErrorPayload,
      invalidResponseError: invalidCountResponseError,
      encodeCount: encodeGeminiCountTokens,
    });
  },
});
