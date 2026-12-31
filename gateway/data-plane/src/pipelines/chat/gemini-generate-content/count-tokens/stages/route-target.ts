import {
  translationEdge,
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
} from '@floway-dev/protocols/anthropic-messages';
import type {
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import {
  toOpenAIResponsesInputTokensPayloadShape,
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

export const geminiGenerateContentCountTokensTargetPicker = countTokensTargetPicker('geminiGenerateContentTargetProtocol');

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
    openaiResponses: translationEdge<'geminiGenerateContentCountTokens', 'openaiResponsesInputTokens'>({}),
    anthropicMessages: translationEdge<'geminiGenerateContentCountTokens', 'anthropicMessagesCountTokens'>({ anthropicBeta: required<readonly string[]>() }),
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

    const translation = {
      model: req.model,
      scope,
      renderInputError: geminiGenerateContentInputError,
      invalidResponseError: invalidCountResponseError,
      encodeCount: encodeGeminiCountTokens,
    };
    if (targetApi === 'openaiResponses') {
      return await executeTranslatedCountTokens({
        ...translation,
        targetApi: 'openaiResponses',
        translate: options => routeGeminiGenerateContentViaOpenAIResponses(rewritten.value, options),
        callTarget: target => scope.to.openaiResponses({
          ...req,
          payload: toOpenAIResponsesInputTokensPayloadShape(target),
        }),
      });
    }

    return await executeTranslatedCountTokens({
      ...translation,
      targetApi: 'anthropicMessages',
      translate: options => routeGeminiGenerateContentViaAnthropicMessages(rewritten.value, options),
      callTarget: target => scope.to.anthropicMessages({
        ...req,
        payload: toAnthropicMessagesCountTokensPayloadShape(target),
        anthropicBeta: [],
      }),
      fallbackErrorBody: geminiRpcErrorPayload,
    });
  },
});
