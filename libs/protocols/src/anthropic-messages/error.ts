import type { DecodedProtocolError } from '../common/error.ts';
import type { BufferedHttpBody } from '../common/request-body.ts';
import { isJsonObject } from '@floway-dev/json-shared';

export interface AnthropicErrorDetail {
  readonly type: string;
  readonly message: string;
  readonly [key: string]: unknown;
}

// Floway uses a LiteLLM-inspired namespace for structured internal diagnostics.
// https://github.com/BerriAI/litellm/blob/cad87a900fbe8b99eba258e6ebb23f58225a8002/litellm/proxy/common_request_processing.py#L943-L975
export interface AnthropicErrorDetailEx extends AnthropicErrorDetail {
  readonly provider_specific_fields?: Record<string, unknown>;
}

export interface AnthropicErrorBody {
  readonly type: 'error';
  readonly error: AnthropicErrorDetail;
  readonly request_id?: string;
  readonly [key: string]: unknown;
}

export interface AnthropicErrorBodyEx extends AnthropicErrorBody {
  readonly error: AnthropicErrorDetailEx;
}

export const isAnthropicErrorBody = (value: unknown): value is AnthropicErrorBody => {
  if (!isJsonObject(value)) return false;
  if (value.type !== 'error') return false;
  const error = value.error;
  return isJsonObject(error)
    && typeof error.type === 'string'
    && typeof error.message === 'string';
};

export const decodeAnthropicError = (
  body: BufferedHttpBody,
): DecodedProtocolError<AnthropicErrorBody> | null => (
  body.kind === 'json' && isAnthropicErrorBody(body.value)
    ? { error: body.value }
    : null
);
