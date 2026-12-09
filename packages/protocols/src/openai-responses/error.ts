import { isOpenAIErrorBody, type OpenAIErrorBody } from '../common/error.ts';
import { isJsonObject } from '../common/json.ts';

export interface OpenAIResponsesFlatErrorBody {
  readonly type: 'error';
  readonly message: string;
  readonly code?: string | null;
  readonly param?: string | null;
  readonly [key: string]: unknown;
}

export type OpenAIResponsesErrorBody = OpenAIErrorBody | OpenAIResponsesFlatErrorBody;

export const isOpenAIResponsesErrorBody = (value: unknown): value is OpenAIResponsesErrorBody => {
  if (isOpenAIErrorBody(value)) return true;
  if (!isJsonObject(value)) return false;
  return value.type === 'error' && typeof value.message === 'string';
};
