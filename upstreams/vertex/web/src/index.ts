import vertexIconUrl from './assets/vertexai.svg?no-inline';
import { VertexConfig } from './config-section';
import { validateVertexManualModel, validateVertexModelsYaml } from './model-validation';
import type { VertexDashboardUpstreamRecord } from '@floway-dev/upstream-vertex-control-plane';
import { VERTEX_CHAT_ENDPOINT_KEYS } from '@floway-dev/upstream-vertex-shared';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const vertexWebRegistration = defineUpstreamWebRegistration<VertexDashboardUpstreamRecord>()({
  kind: 'vertex',
  catalogMode: 'local-manual',
  defaultName: 'Vertex AI',
  displayName: 'Vertex AI',
  icon: { kind: 'svg', url: vertexIconUrl, maskSize: '80% 80%' },
  chatEndpointKeys: VERTEX_CHAT_ENDPOINT_KEYS,
  supportedModelKinds: ['chat', 'decision'],
  decisionTarget: { mode: 'fixed', target: { protocol: 'gemini-decisions' }, showPath: false },
  formatSummary: record => `${record.config.projectId}/${record.config.location}`,
  cloneForCopy: (source, base) => ({
    ...base,
    kind: 'vertex',
    config: structuredClone(source.config),
    manual_models: structuredClone(source.manual_models),
    state: null,
  }),
  // Redacted Vertex records omit `config.credentials` while the editor
  // registers it, so seed an empty string like `withApiKeyField`.
  prepareFormConfig: record => ({
    ...structuredClone(record.config),
    credentials: record.config.credentials ?? '',
  }),
  normalizeSubmitConfig: config => {
    const next = structuredClone(config);
    next.projectId = next.projectId.trim();
    next.location = next.location.trim();
    if (next.credentials !== undefined) next.credentials = next.credentials.trim();
    return next;
  },
  validateManualModel: validateVertexManualModel,
  validateModelsYaml: validateVertexModelsYaml,
  ConfigSection: VertexConfig,
});
