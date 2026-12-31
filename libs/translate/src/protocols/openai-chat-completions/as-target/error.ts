import type { IRErrorPayload } from '../../../ir/output/error.ts';
import { readStandardIRErrorBody, readStandardIRErrorEvent } from '../../../shared/api-error.ts';

export const readOpenAIChatCompletionsErrorBody = (body: unknown): IRErrorPayload | undefined =>
  readStandardIRErrorBody(body);

export const openaiChatCompletionsErrorFromEvent = (error: unknown): IRErrorPayload =>
  typeof error === 'string' ? { message: error } : readStandardIRErrorEvent(error);
