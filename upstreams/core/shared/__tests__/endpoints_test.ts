import { expect, test } from 'vitest';

import { kindForEndpoints } from '../src/endpoints.ts';

test('kindForEndpoints returns embedding for OpenAI Embeddings and chat for chat-protocol endpoints', () => {
  expect(kindForEndpoints({ openaiEmbeddings: {} })).toBe('embedding');
  expect(kindForEndpoints({ openaiChatCompletions: {} })).toBe('chat');
  expect(kindForEndpoints({ anthropicMessages: {} })).toBe('chat');
  expect(kindForEndpoints({ openaiCompletions: {} })).toBe('chat');
});
