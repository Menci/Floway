import type { OpenAIChatCompletionsErrorEvent } from './index.ts';
import { openaiErrorPayloadMessage } from '../common/openai-stream.ts';

export const openaiChatCompletionsErrorPayloadMessage = (value: unknown): string | null =>
  openaiErrorPayloadMessage(value);

export const isOpenAIChatCompletionsErrorEvent = (
  event: unknown,
): event is OpenAIChatCompletionsErrorEvent =>
  openaiChatCompletionsErrorPayloadMessage(event) !== null;
