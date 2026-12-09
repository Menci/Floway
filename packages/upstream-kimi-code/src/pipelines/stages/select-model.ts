import {
  selectKimiCodeMessagesModel,
  selectKimiCodeOpenAIModel,
} from '../../model-selection.ts';
import {
  defineStep,
  optional,
  required,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  protocolErrorResponse,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type UpstreamModel,
} from '@floway-dev/upstream';

const openAIBadRequest = (message: string) =>
  protocolErrorResponse<OpenAIErrorBody>(400, {
    error: { type: 'invalid_request_error', message },
  });

const anthropicBadRequest = (message: string) =>
  protocolErrorResponse<AnthropicErrorBody>(400, {
    type: 'error',
    error: { type: 'invalid_request_error', message },
  });

export const kimiCodeSelectOpenAIModelStage = defineStep({
  name: 'kimi-code:openai:select-model',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<{ readonly service_tier?: string | null | undefined }>(),
    },
    provides: {
      model: required<UpstreamModel>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
    response: required<Err<OperationError<OpenAIErrorBody>>>(),
  },
  execute: async (req, scope) => {
    const selection = selectKimiCodeOpenAIModel(req.model, req.payload.service_tier);
    if (!selection.ok) return openAIBadRequest(selection.error);
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    return await scope.next({ ...req, model: resolvedModel });
  },
});

export const kimiCodeSelectAnthropicModelStage = defineStep({
  name: 'kimi-code:anthropic:select-model',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<{ readonly speed?: unknown }>(),
    },
    provides: {
      model: required<UpstreamModel>(),
    },
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    'outbound.http.dialStartedAt': optional<number>(),
    response: required<Err<OperationError<AnthropicErrorBody>>>(),
  },
  execute: async (req, scope) => {
    const selection = selectKimiCodeMessagesModel(req.model, req.payload.speed);
    if (!selection.ok) return anthropicBadRequest(selection.error);
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    return await scope.next({ ...req, model: resolvedModel });
  },
});
