import { VERTEX_DEFAULT_FLAGS } from './defaults.ts';
import { createVertexUpstream } from './upstream.ts';
import type { UpstreamModule } from '@floway-dev/upstream';

export const vertexUpstreamModule: UpstreamModule = {
  create: createVertexUpstream,
  defaultFlags: VERTEX_DEFAULT_FLAGS,
};
export { assertVertexUpstreamRecord, validateVertexManualModels, type VertexUpstreamConfig } from './config.ts';
export { projectVertexModels } from './upstream.ts';
