import { vertexUpstreamRegistration } from './registration.ts';
import { upstreamRegistry } from '@floway-dev/upstream';

upstreamRegistry.register(vertexUpstreamRegistration);

export {
  assertVertexUpstreamRecord,
  validateVertexManualModels,
  vertexStateSurvivesConfigChange,
  type VertexUpstreamConfig,
} from './config.ts';
export { readVertexUpstreamState, type VertexUpstreamState } from './state.ts';
