import type { BufferedHttpBody } from './request-body.ts';
import { isJsonObject, readSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';

export interface DecodedProtocolError<TError> {
  readonly error: TError;
}

export interface OpenAIErrorDetail {
  readonly message: string;
  readonly type?: string;
  readonly code?: string | null;
  readonly param?: string | null;
  readonly [key: string]: unknown;
}

// Floway uses a LiteLLM-inspired namespace for structured internal diagnostics.
// https://github.com/BerriAI/litellm/blob/cad87a900fbe8b99eba258e6ebb23f58225a8002/litellm/proxy/common_request_processing.py#L943-L975
export interface OpenAIErrorDetailEx extends OpenAIErrorDetail {
  readonly provider_specific_fields?: Record<string, unknown>;
}

export interface OpenAIErrorBody {
  readonly error: OpenAIErrorDetail;
  readonly [key: string]: unknown;
}

export interface OpenAIErrorBodyEx extends OpenAIErrorBody {
  readonly error: OpenAIErrorDetailEx;
}

export interface OpenAIErrorExtra {
  readonly param?: string;
  readonly code?: string | null;
}

export const isOpenAIErrorBody = (value: unknown): value is OpenAIErrorBody => {
  if (!isJsonObject(value)) return false;
  const error = value.error;
  return isJsonObject(error) && typeof error.message === 'string';
};

export const decodeOpenAIError = (
  body: BufferedHttpBody,
): DecodedProtocolError<OpenAIErrorBody> | null => (
  body.kind === 'json' && isOpenAIErrorBody(body.value)
    ? { error: body.value }
    : null
);

export const openaiErrorBody = (
  message: string,
  type = 'invalid_request_error',
  extra?: OpenAIErrorExtra,
): OpenAIErrorBody => ({
  error: {
    message,
    type,
    ...(extra?.param !== undefined ? { param: extra.param } : {}),
    ...(extra?.code !== undefined ? { code: extra.code } : {}),
  },
});

export interface GoogleRpcErrorResponse {
  readonly error: {
    readonly code: MaybeRaw<number>;
    readonly message: string;
    readonly status: string;
    readonly details?: Record<string, unknown>[];
  };
}

// Google RPC status names for the HTTP error codes used by Gemini's JSON APIs.
// https://ai.google.dev/api/rest/v1beta/Status
const GOOGLE_RPC_HTTP_ERROR_STATUSES = new Map<number, string>([
  [400, 'INVALID_ARGUMENT'],
  [401, 'UNAUTHENTICATED'],
  [403, 'PERMISSION_DENIED'],
  [404, 'NOT_FOUND'],
  [408, 'DEADLINE_EXCEEDED'],
  [409, 'ABORTED'],
  [429, 'RESOURCE_EXHAUSTED'],
  [500, 'INTERNAL'],
  [501, 'UNIMPLEMENTED'],
  [502, 'UNAVAILABLE'],
  [503, 'UNAVAILABLE'],
  [504, 'DEADLINE_EXCEEDED'],
]);

export const googleRpcStatusForHttpStatus = (status: number): string | undefined =>
  GOOGLE_RPC_HTTP_ERROR_STATUSES.get(status);

export const googleRpcHttpStatusCode = (status: MaybeRaw<number>): number => {
  const numeric = readSafeJsonInteger(status);
  return numeric !== undefined && numeric >= 400 && numeric <= 599 ? numeric : 500;
};
