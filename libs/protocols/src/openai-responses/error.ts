import {
  isOpenAIErrorBody,
  type DecodedProtocolError,
  type OpenAIErrorBody,
  type OpenAIErrorBodyEx,
} from '../common/error.ts';
import type { BufferedHttpBody } from '../common/request-body.ts';
import { isJsonObject } from '@floway-dev/json-shared';

export interface OpenAIResponsesFlatErrorBody {
  readonly type: 'error';
  readonly message: string;
  readonly code?: string | null;
  readonly param?: string | null;
  readonly [key: string]: unknown;
}

export type OpenAIResponsesErrorBody = OpenAIErrorBody | OpenAIResponsesFlatErrorBody;

export type OpenAIResponsesErrorBodyEx = OpenAIErrorBodyEx | OpenAIResponsesFlatErrorBody;

export const isOpenAIResponsesErrorBody = (value: unknown): value is OpenAIResponsesErrorBody => {
  if (isOpenAIErrorBody(value)) return true;
  if (!isJsonObject(value)) return false;
  return value.type === 'error' && typeof value.message === 'string';
};

export const decodeOpenAIResponsesError = (
  body: BufferedHttpBody,
): DecodedProtocolError<OpenAIResponsesErrorBody> | null => (
  body.kind === 'json' && isOpenAIResponsesErrorBody(body.value)
    ? { error: body.value }
    : null
);
