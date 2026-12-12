import {
  selectKimiCodeMessagesModel,
  selectKimiCodeOpenAIModel,
} from '../../model-selection.ts';
import {
  defineStep,
  required,
  type Err,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  protocolError,
  type OperationError,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const kimiCodeSelectOpenAIModelStage = defineStep({
  name: 'kimi-code:select-openai-model',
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
    response: required<Err<OperationError<OpenAIErrorBody>>>(),
  },
  execute: async (req, scope) => {
    const selection = selectKimiCodeOpenAIModel(req.model, req.payload.service_tier);
    if (!selection.ok) {
      return {
        response: protocolError<OpenAIErrorBody>(400, {
          error: { type: 'invalid_request_error', message: selection.error },
        }),
      };
    }
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    return await scope.next({ ...req, model: resolvedModel });
  },
});

export const kimiCodeSelectAnthropicModelStage = defineStep({
  name: 'kimi-code:select-anthropic-model',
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
    response: required<Err<OperationError<AnthropicErrorBody>>>(),
  },
  execute: async (req, scope) => {
    const selection = selectKimiCodeMessagesModel(req.model, req.payload.speed);
    if (!selection.ok) {
      return {
        response: protocolError<AnthropicErrorBody>(400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: selection.error },
        }),
      };
    }
    const resolvedModel: UpstreamModel = { ...req.model, upstreamModelId: selection.value.modelId };
    return await scope.next({ ...req, model: resolvedModel });
  },
});
