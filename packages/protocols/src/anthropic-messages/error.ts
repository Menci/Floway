import type { DecodedProtocolError } from '../common/error.ts';
import { isJsonObject } from '../common/json.ts';
import type { BufferedHttpBody } from '../common/request-body.ts';

export interface AnthropicErrorDetail {
  readonly type: string;
  readonly message: string;
  readonly [key: string]: unknown;
}

export interface AnthropicErrorBody {
  readonly type: 'error';
  readonly error: AnthropicErrorDetail;
  readonly request_id?: string;
  readonly [key: string]: unknown;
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
