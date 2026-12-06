import { VERTEX_DEFAULT_FLAGS } from './defaults.ts';
import { createVertexUpstream } from './upstream.ts';
import type { UpstreamModule } from '@floway-dev/upstream';

export const vertexUpstreamModule: UpstreamModule = {
  create: createVertexUpstream,
  defaultFlags: VERTEX_DEFAULT_FLAGS,
};
export { assertVertexUpstreamRecord, validateVertexManualModels, vertexStateSurvivesConfigChange, type VertexUpstreamConfig } from './config.ts';
export { assertVertexUpstreamState, emptyVertexUpstreamState, readVertexUpstreamState, type VertexAccessTokenEntry, type VertexUpstreamState } from './state.ts';
export { projectVertexModels } from './upstream.ts';
