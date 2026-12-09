import {
  selectKimiCodeMessagesModel,
  selectKimiCodeOpenAIModel,
} from '../../model-selection.ts';
import {
  optional,
  required,
  type Step,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  protocolErrorResponse,
  upstreamOpSpaces,
  type UpstreamModel,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const SELECT_MODEL_REQUEST_SPEC = {
  needs: {
    model: required,
    payload: required,
  },
  provides: {
    model: required,
  },
} as const;

const SELECT_MODEL_RESPONSE_SPEC = {
  provides: {
    model: required,
  },
} as const;

const SELECT_MODEL_SHORT_CIRCUIT_SPEC = {
  'outbound.http.head': required,
  'outbound.http.dialStartedAt': optional,
  response: required,
} as const;

const openAIBadRequest = (message: string) =>
  protocolErrorResponse<OpenAIErrorBody>(400, {
    error: { type: 'invalid_request_error', message },
  });

const anthropicBadRequest = (message: string) =>
  protocolErrorResponse<AnthropicErrorBody>(400, {
    type: 'error',
    error: { type: 'invalid_request_error', message },
  });

export const kimiCodeSelectOpenAIChatCompletionsModelStage: Step<
  UpstreamRequest<'openaiChatCompletions'>,
  UpstreamResponse<'openaiChatCompletions'>,
  UpstreamServices
> = upstreamOpSpaces.openaiChatCompletions.stage.step({
  name: 'kimi-code:openai-chat-completions:select-model',
  request: SELECT_MODEL_REQUEST_SPEC,
  response: SELECT_MODEL_RESPONSE_SPEC,
  shortCircuit: SELECT_MODEL_SHORT_CIRCUIT_SPEC,
  execute: async (req, scope) => {
    const selection = selectKimiCodeOpenAIModel(req.model, req.payload.service_tier);
    if (!selection.ok) return openAIBadRequest(selection.error);
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    const res = await scope.next({ ...req, model: resolvedModel });
    return { ...res, model: resolvedModel };
  },
});

export const kimiCodeSelectOpenAIResponsesModelStage: Step<
  UpstreamRequest<'openaiResponses'>,
  UpstreamResponse<'openaiResponses'>,
  UpstreamServices
> = upstreamOpSpaces.openaiResponses.stage.step({
  name: 'kimi-code:openai-responses:select-model',
  request: SELECT_MODEL_REQUEST_SPEC,
  response: SELECT_MODEL_RESPONSE_SPEC,
  shortCircuit: SELECT_MODEL_SHORT_CIRCUIT_SPEC,
  execute: async (req, scope) => {
    const selection = selectKimiCodeOpenAIModel(req.model, req.payload.service_tier);
    if (!selection.ok) return openAIBadRequest(selection.error);
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    const res = await scope.next({ ...req, model: resolvedModel });
    return { ...res, model: resolvedModel };
  },
});

export const kimiCodeSelectAnthropicMessagesModelStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'kimi-code:anthropic-messages:select-model',
  request: SELECT_MODEL_REQUEST_SPEC,
  response: SELECT_MODEL_RESPONSE_SPEC,
  shortCircuit: SELECT_MODEL_SHORT_CIRCUIT_SPEC,
  execute: async (req, scope) => {
    const selection = selectKimiCodeMessagesModel(req.model, req.payload.speed);
    if (!selection.ok) return anthropicBadRequest(selection.error);
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    const res = await scope.next({ ...req, model: resolvedModel });
    return { ...res, model: resolvedModel };
  },
});

export const kimiCodeSelectAnthropicMessagesCountTokensModelStage: Step<
  UpstreamRequest<'anthropicMessagesCountTokens'>,
  UpstreamResponse<'anthropicMessagesCountTokens'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessagesCountTokens.stage.step({
  name: 'kimi-code:anthropic-messages-count-tokens:select-model',
  request: SELECT_MODEL_REQUEST_SPEC,
  response: SELECT_MODEL_RESPONSE_SPEC,
  shortCircuit: SELECT_MODEL_SHORT_CIRCUIT_SPEC,
  execute: async (req, scope) => {
    const selection = selectKimiCodeMessagesModel(req.model, req.payload.speed);
    if (!selection.ok) return anthropicBadRequest(selection.error);
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    const res = await scope.next({ ...req, model: resolvedModel });
    return { ...res, model: resolvedModel };
  },
});
