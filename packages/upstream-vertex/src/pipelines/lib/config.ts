import { parseVertexUpstreamConfig, type VertexUpstreamConfig } from '../../config.ts';
import type { VertexCredentials } from '../../credentials.ts';
import type { UpstreamSnapshot } from '@floway-dev/upstream';

export const parseVertexUpstreamSnapshot = (
  upstream: UpstreamSnapshot,
): { config: VertexUpstreamConfig; credentials: VertexCredentials } => {
  if (upstream.kind !== 'vertex') {
    throw new Error(`Expected vertex upstream record, got ${upstream.kind}`);
  }
  return parseVertexUpstreamConfig(upstream.config);
};
