import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../config.ts';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const parseCustomConfigFromSnapshot = (upstream: UpstreamSnapshot): CustomUpstreamConfig => {
  if (upstream.kind !== 'custom') {
    throw new Error(`Expected custom upstream record, got ${upstream.kind}`);
  }
  return parseCustomUpstreamConfig(upstream.config);
};
