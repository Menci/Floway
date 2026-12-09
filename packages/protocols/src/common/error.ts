import { isJsonObject } from './json.ts';

export interface OpenAIErrorDetail {
  readonly message: string;
  readonly type?: string;
  readonly code?: string | null;
  readonly param?: string | null;
  readonly [key: string]: unknown;
}

export interface OpenAIErrorBody {
  readonly error: OpenAIErrorDetail;
  readonly [key: string]: unknown;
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
