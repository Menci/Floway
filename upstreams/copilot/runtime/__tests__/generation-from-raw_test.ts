import { test } from 'vitest';

import { generationFromCopilotRaw } from '../src/generation-from-raw.ts';
import type { CopilotRawModel } from '../src/types.ts';
import { assertEquals } from '@floway-dev/test-utils';

const rawModel = (supports: NonNullable<NonNullable<CopilotRawModel['capabilities']>['supports']>): CopilotRawModel => ({
  id: 'test-model',
  capabilities: { supports },
});

test('generationFromCopilotRaw returns undefined when capabilities.supports is absent', () => {
  assertEquals(generationFromCopilotRaw({ id: 'test-model', capabilities: { type: 'chat' } }), undefined);
});

test('generationFromCopilotRaw combines vision, reasoning effort, budget, adaptive, and can_disable', () => {
  const generation = generationFromCopilotRaw(rawModel({
    vision: true,
    reasoning_effort: ['low', 'medium', 'high'],
    min_thinking_budget: 1024,
    max_thinking_budget: 32768,
    adaptive_thinking: true,
  }));
  assertEquals(generation, {
    modalities: { input: ['text', 'image'], output: ['text'] },
    reasoning: {
      effort: { supported: ['low', 'medium', 'high'], default: 'medium' },
      budget_tokens: { min: 1024, max: 32768 },
      adaptive: true,
      can_disable: true,
    },
  });

  assertEquals(generationFromCopilotRaw(rawModel({
    reasoning_effort: ['none', 'low', 'medium', 'high'],
  })), {
    reasoning: {
      effort: { supported: ['low', 'medium', 'high'], default: 'medium' },
      can_disable: true,
    },
  });
});

test('generationFromCopilotRaw attaches audio input modality for hardcoded Responses audio models only', () => {
  assertEquals(generationFromCopilotRaw({
    id: 'gpt-6.3-astra',
    capabilities: { supports: { vision: true, reasoning_effort: ['low', 'medium', 'high', 'xhigh', 'max'] } },
  }), {
    modalities: { input: ['text', 'image', 'audio'], output: ['text'] },
    reasoning: { effort: { supported: ['low', 'medium', 'high', 'xhigh', 'max'], default: 'medium' } },
  });

  assertEquals(generationFromCopilotRaw({ id: 'gpt-6.3-astra', capabilities: { type: 'chat' } }), {
    modalities: { input: ['text', 'audio'], output: ['text'] },
  });

  assertEquals(generationFromCopilotRaw({
    id: 'gpt-6.2-astra',
    capabilities: { supports: { vision: true } },
  }), {
    modalities: { input: ['text', 'image'], output: ['text'] },
  });

  assertEquals(generationFromCopilotRaw({
    id: 'gemini-4-neon',
    capabilities: { supports: { vision: true } },
  }), {
    modalities: { input: ['text', 'image'], output: ['text'] },
  });
});
