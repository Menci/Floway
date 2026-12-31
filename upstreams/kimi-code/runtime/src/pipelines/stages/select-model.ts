import {
  selectKimiCodeMessagesModel,
  selectKimiCodeOpenAIModel,
} from '../../model-selection.ts';
import {
  defineStep,
  required,
  type Err,
  type Result,
} from '@floway-dev/pipeline';
import type { AnthropicErrorBody } from '@floway-dev/protocols/anthropic-messages';
import type { OpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  protocolError,
  type OperationError,
  type UpstreamModel,
} from '@floway-dev/upstream';

const createKimiCodeSelectModelStage = <
  TPayload,
  TErrorBody,
>(
  name: string,
  select: (model: UpstreamModel, payload: TPayload) => Result<{ readonly modelId: string }, string>,
  toErrorBody: (message: string) => TErrorBody,
) =>
  defineStep({
    name,
    request: {
      needs: {
        model: required<UpstreamModel>(),
        payload: required<TPayload>(),
      },
      provides: {
        model: required<UpstreamModel>(),
      },
    },
    shortCircuit: {
      response: required<Err<OperationError<TErrorBody>>>(),
    },
    execute: async (req, scope) => {
      const selection = select(req.model, req.payload);
      if (!selection.ok) {
        return { response: protocolError<TErrorBody>(400, toErrorBody(selection.error)) };
      }
      return await scope.next({
        ...req,
        model: { ...req.model, upstreamModelId: selection.value.modelId },
      });
    },
  });

export const kimiCodeSelectOpenAIModelStage = createKimiCodeSelectModelStage<
  { readonly service_tier?: string | null | undefined },
  OpenAIErrorBody
>(
  'kimi-code:select-openai-model',
  (model, payload) => selectKimiCodeOpenAIModel(model, payload.service_tier),
  message => ({ error: { type: 'invalid_request_error', message } }),
);

export const kimiCodeSelectAnthropicModelStage = createKimiCodeSelectModelStage<
  { readonly speed?: unknown },
  AnthropicErrorBody
>(
  'kimi-code:select-anthropic-model',
  (model, payload) => selectKimiCodeMessagesModel(model, payload.speed),
  message => ({ type: 'error', error: { type: 'invalid_request_error', message } }),
);
