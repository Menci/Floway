import { VERTEX_DEFAULT_OPTIONS } from './defaults.ts';
import { projectVertexModels } from './models.ts';
import { vertexPipelines } from './pipelines/index.ts';
import type { UpstreamRegistration } from '@floway-dev/upstream';

export const vertexUpstreamRegistration: UpstreamRegistration = {
  kind: 'vertex',
  defaultOptions: VERTEX_DEFAULT_OPTIONS,
  catalogMode: 'local-manual',
  pipelines: vertexPipelines,
  getModels: (record, { manualModels = [] }) => Promise.resolve(projectVertexModels(record, manualModels)),
  projectManualModels: projectVertexModels,
};
