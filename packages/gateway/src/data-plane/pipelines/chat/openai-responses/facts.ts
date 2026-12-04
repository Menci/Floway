import { openaiApiErrorBytes } from '../../common/errors.ts';
import {
  isAbortedUpstreamStreamError,
  upstreamStreamErrorToError,
} from '../../common/http-encode.ts';
import { defineChatOpFacts } from '../common/facts.ts';
import { chatTargetPicker } from '../common/target-picker.ts';
import { jsonProtocolError, type ProtocolError, type UpstreamStreamError } from '@floway-dev/upstream';

export { isAbortedUpstreamStreamError, upstreamStreamErrorToError };

export interface OpenAIResponsesHttpDelivery {
  readonly stream: boolean;
  readonly createdAt: number;
}

export interface OpenAIResponsesCompactDelivery {
  readonly createdAt: number;
}

export interface OpenAIResponsesWebSocketDelivery {
  readonly createdAt: number;
}

export interface OpenAIResponsesWebSocketExtraRequestFacts {
  'ws.responseId': string;
  'ws.sessionId': string;
  'ws.warmup': boolean;
}

// Body space shared by native OpenAI Responses turns and translated peer chat calls.
export const openaiResponsesBodySpace = defineChatOpFacts<'openaiResponses'>();

// HTTP `/v1/responses` space carrying required streaming & creation-timestamp delivery preferences.
export const openaiResponsesHttpSpace = defineChatOpFacts<
  'openaiResponses',
  OpenAIResponsesHttpDelivery
>();

// HTTP `/v1/responses/compact` space carrying creation timestamp without a dummy `stream` flag.
export const openaiResponsesCompactSpace = defineChatOpFacts<
  'openaiResponsesCompact',
  OpenAIResponsesCompactDelivery
>();

// WebSocket `/v1/responses` space extending Responses with scalar `ws.*` facts exclusively here.
export const openaiResponsesWebSocketSpace = defineChatOpFacts<
  'openaiResponses',
  OpenAIResponsesWebSocketDelivery,
  OpenAIResponsesWebSocketExtraRequestFacts
>({});

// Covers both generate and compact: every non-Responses target is reachable
// via the compact shim, which pivots compact to generate dispatch.
export const openaiResponsesTarget = chatTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

export interface OpenAIResponsesInputErrorDetails {
  readonly message: string;
  readonly param?: string | null;
  readonly code?: string | null;
  readonly errorType?: string;
}

export const openaiResponsesInputProtocolError = (
  details: OpenAIResponsesInputErrorDetails,
): ProtocolError => jsonProtocolError(
  400,
  {
    error: {
      message: details.message,
      type: details.errorType ?? 'invalid_request_error',
      param: details.param === undefined ? 'input' : details.param,
      code: details.code === undefined ? null : details.code,
    },
  },
  'local',
);

export const openaiResponsesMissingModelError = (modelId: string): ProtocolError => ({
  status: 404,
  headers: [['content-type', 'application/json']],
  body: openaiApiErrorBytes(`Model ${modelId} is not available on any configured upstream.`),
  source: 'local',
});

export const openaiResponsesUnsupportedModelError = (modelId: string): ProtocolError => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: openaiApiErrorBytes(`Model ${modelId} does not support the /responses endpoint.`),
  source: 'local',
});

export const openaiResponsesRoutingUnavailableError = (message: string): ProtocolError => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: openaiApiErrorBytes(message, 'invalid_request_error', {
    param: 'input',
    code: 'responses_item_routing_unavailable',
  }),
  source: 'local',
});

export const wrapNonJsonOpenAIResponsesError = (text: string, status: number): Record<string, unknown> => {
  const type = status >= 500 ? 'server_error' : 'invalid_request_error';
  return {
    error: {
      type,
      code: type,
      message: text.length > 0 ? text : `OpenAI Responses request failed with status ${status}.`,
      param: null,
    },
  };
};

export const upstreamStreamErrorMessage = (error: UpstreamStreamError): string => {
  switch (error.kind) {
  case 'aborted':
    return error.reason instanceof Error ? error.reason.message : 'OpenAI Responses stream aborted';
  case 'transport':
    return error.error.kind === 'aborted'
      ? (error.error.reason instanceof Error ? error.error.reason.message : 'OpenAI Responses stream aborted')
      : error.error.message;
  case 'parse':
  case 'incomplete':
    return error.message;
  }
};
