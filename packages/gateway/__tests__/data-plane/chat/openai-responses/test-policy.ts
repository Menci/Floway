import type { OpenAIResponsesStatePolicy } from '../../../../src/data-plane/chat/openai-responses/items/store.ts';

export const TEST_OPENAI_RESPONSES_RETENTION_SECONDS = 30 * 24 * 60 * 60;

export const testOpenAIResponsesStatePolicy = (
  id = 'key-a',
): OpenAIResponsesStatePolicy => ({
  id,
  openaiResponsesRetentionSeconds: TEST_OPENAI_RESPONSES_RETENTION_SECONDS,
});
