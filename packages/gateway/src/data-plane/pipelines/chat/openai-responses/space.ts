import { openaiApiErrorPayload } from '../../common/lib/errors.ts';
import {
  isAbortedUpstreamStreamError,
  upstreamStreamErrorToError,
} from '../../common/lib/http-encode.ts';
import { chatTargetPicker } from '../common/lib/target-picker.ts';
import {
  jsonUpstreamError,
  type UpstreamError,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export { isAbortedUpstreamStreamError, upstreamStreamErrorToError };

const utf8Decoder = new TextDecoder();

export type DecodedUpstreamErrorBody =
  | { readonly kind: 'json'; readonly value: unknown }
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'none' };

export const decodeUpstreamErrorBody = (body: Uint8Array): DecodedUpstreamErrorBody => {
  if (body.byteLength === 0) return { kind: 'none' };
  const text = utf8Decoder.decode(body);
  const trimmed = text.trim();
  if (trimmed.length > 0) {
    try {
      return { kind: 'json', value: JSON.parse(trimmed) as unknown };
    } catch {
      // Non-JSON payload falls through to raw text.
    }
  }
  return { kind: 'text', text };
};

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

export const openaiResponsesInputError = (
  details: OpenAIResponsesInputErrorDetails,
): UpstreamError => jsonUpstreamError(
  'rejected',
  400,
  {
    error: {
      message: details.message,
      type: details.errorType ?? 'invalid_request_error',
      param: details.param === undefined ? 'input' : details.param,
      code: details.code === undefined ? null : details.code,
    },
  },
);

export const openaiResponsesMissingModelError = (modelId: string): UpstreamError =>
  jsonUpstreamError(
    'rejected',
    404,
    openaiApiErrorPayload(`Model ${modelId} is not available on any configured upstream.`),
  );

export const openaiResponsesUnsupportedModelError = (modelId: string): UpstreamError =>
  jsonUpstreamError(
    'rejected',
    400,
    openaiApiErrorPayload(`Model ${modelId} does not support the /responses endpoint.`),
  );

export const openaiResponsesRoutingUnavailableError = (message: string): UpstreamError =>
  jsonUpstreamError(
    'rejected',
    400,
    openaiApiErrorPayload(message, 'invalid_request_error', {
      param: 'input',
      code: 'responses_item_routing_unavailable',
    }),
  );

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
