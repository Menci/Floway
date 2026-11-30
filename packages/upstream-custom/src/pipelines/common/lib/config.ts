import { parseCustomUpstreamConfig, type CustomUpstreamConfig } from '../../../config.ts';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const customConfig = (upstream: UpstreamSnapshot): CustomUpstreamConfig => {
  if (upstream.kind !== 'custom') throw new Error(`Expected custom upstream, got ${upstream.kind}`);
  return parseCustomUpstreamConfig(upstream.config);
};
