import { test } from 'vitest';

import type { OllamaRawModel } from '../src/fetch-models.ts';
import { generationFromOllamaRaw } from '../src/generation-from-raw.ts';
import { assertEquals } from '@floway-dev/test-utils';

const rawModel = (id: string, capabilities: string[]): OllamaRawModel => ({
  id,
  capabilities: new Set(capabilities),
});

const EFFORT_PRESET = { supported: ['low', 'medium', 'high'], default: 'medium' };

test('generationFromOllamaRaw vision + thinking → both modalities and effort reasoning', () => {
  const generation = generationFromOllamaRaw(rawModel('gpt-oss:120b', ['vision', 'thinking']));
  assertEquals(generation, {
    modalities: { input: ['text', 'image'], output: ['text'] },
    reasoning: { effort: EFFORT_PRESET },
  });
});

test('generationFromOllamaRaw neither vision nor thinking → undefined', () => {
  assertEquals(generationFromOllamaRaw(rawModel('mistral:7b', ['completion', 'tools'])), undefined);
});
