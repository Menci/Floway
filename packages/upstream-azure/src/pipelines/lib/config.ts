import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../../config.ts';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const parseAzureConfigFromSnapshot = (upstream: UpstreamSnapshot): AzureUpstreamConfig => {
  if (upstream.kind !== 'azure') {
    throw new Error(`Expected azure upstream record, got ${upstream.kind}`);
  }
  return parseAzureUpstreamConfig(upstream.config);
};
