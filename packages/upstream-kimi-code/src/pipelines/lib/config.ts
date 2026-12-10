import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../../config.ts';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const parseKimiCodeConfigFromSnapshot = (upstream: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (upstream.kind !== 'kimi-code') {
    throw new Error(`Expected kimi-code upstream record, got ${upstream.kind}`);
  }
  return parseKimiCodeUpstreamConfig(upstream.config);
};
