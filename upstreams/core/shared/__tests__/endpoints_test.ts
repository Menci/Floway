import { expect, test } from 'vitest';

import {
  hasChatEndpoint,
  hasImageEndpoint,
  hasTextGenerationEndpoint,
  kindForEndpoints,
} from '../src/endpoints.ts';

test('kindForEndpoints maps each endpoint family to its model kind', () => {
  expect(kindForEndpoints({ openaiEmbeddings: {} })).toBe('embedding');
  expect(kindForEndpoints({ rerank: {} })).toBe('rerank');
  expect(kindForEndpoints({ openaiAudioTranscriptions: {} })).toBe('transcription');
  expect(kindForEndpoints({ decision: {} })).toBe('decision');
  expect(kindForEndpoints({ openaiChatCompletions: {} })).toBe('generation');
  expect(kindForEndpoints({ anthropicMessages: {} })).toBe('generation');
  expect(kindForEndpoints({ openaiCompletions: {} })).toBe('generation');
  expect(kindForEndpoints({ geminiGenerateContent: {} })).toBe('generation');
  expect(kindForEndpoints({ openaiImagesGenerations: {}, openaiImagesEdits: {} })).toBe('generation');
});

test('endpoint predicates distinguish chat, text-generation, and image endpoints', () => {
  expect(hasChatEndpoint({ openaiChatCompletions: {} })).toBe(true);
  expect(hasChatEndpoint({ geminiGenerateContent: {} })).toBe(true);
  expect(hasChatEndpoint({ openaiCompletions: {} })).toBe(false);
  expect(hasChatEndpoint({ openaiImagesGenerations: {} })).toBe(false);

  expect(hasTextGenerationEndpoint({ openaiCompletions: {} })).toBe(true);
  expect(hasTextGenerationEndpoint({ anthropicMessages: {} })).toBe(true);
  expect(hasTextGenerationEndpoint({ openaiImagesGenerations: {}, openaiImagesEdits: {} })).toBe(false);

  expect(hasImageEndpoint({ openaiImagesGenerations: {} })).toBe(true);
  expect(hasImageEndpoint({ openaiImagesEdits: {} })).toBe(true);
  expect(hasImageEndpoint({ geminiGenerateContent: {} })).toBe(false);
});
