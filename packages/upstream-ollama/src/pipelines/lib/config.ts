import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../../config.ts';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const parseOllamaConfigFromSnapshot = (upstream: UpstreamSnapshot): OllamaUpstreamConfig => {
  if (upstream.kind !== 'ollama') {
    throw new Error(`Expected ollama upstream record, got ${upstream.kind}`);
  }
  return parseOllamaUpstreamConfig(upstream.config);
};
