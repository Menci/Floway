import { gatewayErrorStatus, geminiGatewayHttpStatus } from '../../../common/lib/error-envelope.ts';
import { generateAnthropicId } from '@floway-dev/protocols/anthropic-messages';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { ProtocolError } from '@floway-dev/upstream';

export type ChatServeFailure =
  | { readonly kind: 'model-missing'; readonly model: string }
  | { readonly kind: 'model-unsupported'; readonly model: string }
  | { readonly kind: 'routing-unavailable'; readonly message: string };

export type OpenAIResponsesServeFailure =
  | ChatServeFailure
  | { readonly kind: 'item-not-found'; readonly itemId: string };

export interface InputErrorDetails {
  readonly message: string;
  readonly param?: string;
  readonly code?: string;
}

export const noViableCandidateFailure = (sawModel: boolean, model: string): ChatServeFailure =>
  sawModel
    ? { kind: 'model-unsupported', model }
    : { kind: 'model-missing', model };

export const inputErrorFields = (error: InputErrorDetails): JsonObject | undefined => {
  const fields: JsonObject = {
    ...(error.param === undefined ? {} : { param: error.param }),
    ...(error.code === undefined ? {} : { code: error.code }),
  };
  return Object.keys(fields).length === 0 ? undefined : fields;
};

// --- OpenAI (Chat Completions / Responses) ---

export const openaiLocalProtocolError = (
  status: number,
  message: string,
  extra?: { readonly param?: string; readonly code?: string | null; readonly type?: string },
): ProtocolError => ({
  source: 'local',
  status,
  body: {
    error: {
      message,
      type: extra?.type ?? 'invalid_request_error',
      ...(extra?.param !== undefined ? { param: extra.param } : {}),
      ...(extra?.code !== undefined ? { code: extra.code } : {}),
    },
  },
});

export const openaiChatCompletionsInputProtocolError = (error: InputErrorDetails): ProtocolError =>
  openaiLocalProtocolError(400, error.message, { param: error.param ?? 'messages', code: null });

export const openaiChatCompletionsServeFailureError = (failure: ChatServeFailure): ProtocolError => {
  switch (failure.kind) {
  case 'routing-unavailable':
    return openaiLocalProtocolError(400, failure.message, { param: 'input', code: 'responses_item_routing_unavailable' });
  case 'model-missing':
    return openaiLocalProtocolError(404, `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return openaiLocalProtocolError(400, `Model ${failure.model} does not support the /chat/completions endpoint.`);
  }
};

export const openaiResponsesInputProtocolError = (error: InputErrorDetails): ProtocolError =>
  openaiLocalProtocolError(400, error.message, { param: error.param ?? 'input', code: error.code ?? null });

export const openaiResponsesServeFailureError = (failure: OpenAIResponsesServeFailure): ProtocolError => {
  switch (failure.kind) {
  case 'item-not-found':
    return openaiLocalProtocolError(404, `Item with id '${failure.itemId}' not found.`, { param: 'input', code: null });
  case 'routing-unavailable':
    return openaiLocalProtocolError(400, failure.message, { param: 'input', code: 'responses_item_routing_unavailable' });
  case 'model-missing':
    return openaiLocalProtocolError(404, `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return openaiLocalProtocolError(400, `Model ${failure.model} does not support the /responses endpoint.`);
  }
};

// --- Anthropic Messages ---

export const anthropicLocalProtocolError = (
  status: number,
  type: string,
  message: string,
  extension?: JsonObject,
): ProtocolError => ({
  source: 'local',
  status,
  body: {
    type: 'error',
    error: {
      type,
      message,
      ...(extension === undefined ? {} : { provider_specific_fields: extension }),
    },
    request_id: generateAnthropicId('req'),
  },
});

export const anthropicInputProtocolError = (error: InputErrorDetails): ProtocolError =>
  anthropicLocalProtocolError(400, 'invalid_request_error', error.message, inputErrorFields(error));

export const anthropicServeFailureError = (
  failure: ChatServeFailure,
  endpoint: 'generate' | 'countTokens',
): ProtocolError => {
  const endpointPath = endpoint === 'countTokens' ? '/messages/count_tokens' : '/messages';
  switch (failure.kind) {
  case 'routing-unavailable':
    return anthropicLocalProtocolError(400, 'invalid_request_error', failure.message);
  case 'model-missing':
    return anthropicLocalProtocolError(404, 'not_found_error', `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return anthropicLocalProtocolError(400, 'invalid_request_error', `Model ${failure.model} does not support the ${endpointPath} endpoint.`);
  }
};

// --- Gemini GenerateContent ---

export const geminiLocalProtocolError = (
  status: number,
  message: string,
  extension?: JsonObject,
): ProtocolError => {
  const code = geminiGatewayHttpStatus(status);
  return {
    source: 'local',
    status: code,
    body: {
      error: {
        code,
        message,
        status: gatewayErrorStatus(code),
        ...(extension === undefined
          ? {}
          : { details: [{ '@type': 'type.googleapis.com/google.protobuf.Struct', value: extension }] }),
      },
    },
  };
};

export const geminiInputProtocolError = (error: InputErrorDetails): ProtocolError =>
  geminiLocalProtocolError(400, error.message, inputErrorFields(error));

export const geminiServeFailureError = (
  failure: ChatServeFailure,
  endpoint: 'generate' | 'countTokens',
): ProtocolError => {
  switch (failure.kind) {
  case 'routing-unavailable':
    return geminiLocalProtocolError(400, failure.message);
  case 'model-missing':
    return geminiLocalProtocolError(404, `Model ${failure.model} is not available on any configured upstream.`);
  case 'model-unsupported':
    return geminiLocalProtocolError(
      400,
      `Model ${failure.model} does not support ${endpoint === 'countTokens' ? 'countTokens' : 'the Gemini generateContent endpoint'}.`,
    );
  }
};
