import { VertexConfig } from './config-section';
import { vertexWebMeta } from './meta';
import type { VertexDashboardUpstreamRecord } from '@floway-dev/upstream-vertex-control-plane';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const vertexWebRegistration = defineUpstreamWebRegistration<VertexDashboardUpstreamRecord>()({
  ...vertexWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Vertex AI',
  ConfigSection: VertexConfig,
});
