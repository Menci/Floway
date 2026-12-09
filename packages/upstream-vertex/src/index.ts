import { VERTEX_DEFAULT_FLAGS } from './defaults.ts';
import { projectVertexModels } from './models.ts';
import { vertexPipelines } from './pipelines/index.ts';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export const vertexUpstreamPlugin: UpstreamPlugin = {
  kind: 'vertex',
  defaultFlags: VERTEX_DEFAULT_FLAGS,
  pipelines: vertexPipelines,
  getModels: (record, { manualModels = [] }) => Promise.resolve(projectVertexModels(record, manualModels)),
  runScheduledTask: async () => {},
};

export {
  assertVertexUpstreamRecord,
  validateVertexManualModels,
  vertexStateSurvivesConfigChange,
  type VertexUpstreamConfig,
} from './config.ts';
export { projectVertexModels } from './models.ts';
export { readVertexUpstreamState, type VertexUpstreamState } from './state.ts';
