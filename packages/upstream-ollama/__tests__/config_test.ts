import { describe, expect, test } from 'vitest';

import { parseOllamaUpstreamConfig, validateOllamaManualModels } from '../src/config.ts';
import { assertThrows } from '@floway-dev/test-utils';

describe('Ollama config validation', () => {
  test('parseOllamaUpstreamConfig trims apiKey and normalizes whitespace-only apiKey to undefined', () => {
    expect(parseOllamaUpstreamConfig({ baseUrl: 'https://ollama.com', apiKey: '   \t\n  ' })).toEqual({
      baseUrl: 'https://ollama.com',
      cloudUsage: false,
    });
    expect(parseOllamaUpstreamConfig({ baseUrl: 'https://ollama.com', apiKey: '  ollama_secret  ' })).toEqual({
      baseUrl: 'https://ollama.com',
      apiKey: 'ollama_secret',
      cloudUsage: false,
    });
  });

  test('validateOllamaManualModels rejects rerank models and operator-supplied decisionTarget', () => {
    assertThrows(
      () => validateOllamaManualModels([{
        upstreamModelId: 'reranker',
        kind: 'rerank',
        endpoints: { rerank: {} },
        rerankTarget: { protocol: 'cohere-v2' },
      }]),
      Error,
    );
    assertThrows(
      () => validateOllamaManualModels([{
        upstreamModelId: 'clef',
        kind: 'chat',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'openai-decisions' },
      }]),
      Error,
    );
  });
});
