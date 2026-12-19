import { describe, expect, test } from 'vitest';

import {
  parseOllamaConfigFromSnapshot,
  parseOllamaUpstreamConfig,
  validateOllamaManualModels,
} from '../src/config.ts';
import { assertThrows } from '@floway-dev/test-utils';
import { stubUpstreamSnapshot } from '@floway-dev/upstream/testing';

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
        kind: 'generation',
        endpoints: { decision: {} },
        decisionTarget: { protocol: 'openai-decisions' },
      }]),
      Error,
    );
  });

  test('parseOllamaConfigFromSnapshot memoizes parsed config per snapshot instance', () => {
    const firstSnapshot = stubUpstreamSnapshot({
      kind: 'ollama',
      config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_secret', cloudUsage: true },
    });
    const secondSnapshot = stubUpstreamSnapshot({
      kind: 'ollama',
      config: { baseUrl: 'https://ollama.com', apiKey: 'ollama_secret', cloudUsage: true },
    });

    const first = parseOllamaConfigFromSnapshot(firstSnapshot);
    expect(parseOllamaConfigFromSnapshot(firstSnapshot)).toBe(first);
    expect(parseOllamaConfigFromSnapshot(secondSnapshot)).not.toBe(first);
  });
});
