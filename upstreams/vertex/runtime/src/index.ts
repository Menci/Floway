import { VERTEX_DEFAULT_FLAGS } from './defaults.ts';
import { projectVertexModels } from './models.ts';
import { vertexPipelines } from './pipelines/index.ts';
import { upstreamRegistry, type UpstreamRegistration } from '@floway-dev/upstream';

export const vertexUpstreamRegistration: UpstreamRegistration = {
  kind: 'vertex',
  defaultFlags: VERTEX_DEFAULT_FLAGS,
  catalogMode: 'local-manual',
  pipelines: vertexPipelines,
  getModels: (record, { manualModels = [] }) => Promise.resolve(projectVertexModels(record, manualModels)),
  projectManualModels: projectVertexModels,
};

upstreamRegistry.register(vertexUpstreamRegistration);

export {
  assertVertexUpstreamRecord,
  validateVertexManualModels,
  vertexStateSurvivesConfigChange,
  type VertexUpstreamConfig,
} from './config.ts';
export { projectVertexModels } from './models.ts';
export { readVertexUpstreamState, type VertexUpstreamState } from './state.ts';
