import { z } from 'zod';

import type { UpstreamModelConfig } from '@floway-dev/upstream';
import {
  cloneValue,
  defineUpstreamControlPlanePlugin,
  hasSecret,
  upstreamModelSchema,
  type DashboardUpstreamRecordBase,
} from '@floway-dev/upstream-control-plane';
import {
  assertVertexUpstreamRecord,
  readVertexUpstreamState,
  validateVertexManualModels,
  vertexStateSurvivesConfigChange,
  vertexUpstreamRegistration,
  type VertexUpstreamConfig as StoredVertexUpstreamConfig,
  type VertexUpstreamState as StoredVertexUpstreamState,
} from '@floway-dev/upstream-vertex';

export type VertexUpstreamConfig = Omit<StoredVertexUpstreamConfig, 'credentials'> & {
  credentials?: string;
  credentialsSet?: boolean;
};

export interface VertexUpstreamState {
  accessToken: { expiresAt: number } | null;
}

export type VertexDashboardUpstreamRecord = DashboardUpstreamRecordBase & {
  kind: 'vertex';
  config: VertexUpstreamConfig;
  manual_models: UpstreamModelConfig[];
  state: VertexUpstreamState | StoredVertexUpstreamState | null;
};

// `credentials` is the JSON text of application_default_credentials.json,
// parsed by `@floway-dev/upstream-vertex`. A blank `projectId` falls back to
// the project named in the credentials.
export const vertexConfigSchema = z.object({
  projectId: z.string().exactOptional(),
  location: z.string().min(1),
  credentials: z.string().exactOptional(),
});

export const vertexManualModelsSchema = z.array(upstreamModelSchema)
  .min(1, 'manual_models must be a non-empty array');

export const vertexControlPlanePlugin = defineUpstreamControlPlanePlugin<VertexDashboardUpstreamRecord>()({
  kind: 'vertex',
  runtime: vertexUpstreamRegistration,
  createBodyFields: {
    config: vertexConfigSchema,
    manual_models: vertexManualModelsSchema,
  },
  normalizeConfig: record => assertVertexUpstreamRecord(record).config,
  stateSurvivesConfigChange: (previousConfig, nextConfig) =>
    vertexStateSurvivesConfigChange(previousConfig, nextConfig as StoredVertexUpstreamConfig),
  validateManualModels: validateVertexManualModels,
  serializeRedacted: (base, upstream, manualModels) => {
    const { config } = assertVertexUpstreamRecord(upstream);
    const parsedState = upstream.state === null ? null : readVertexUpstreamState(upstream.state);
    const state: VertexUpstreamState | null = parsedState === null
      ? null
      : { accessToken: parsedState.accessToken === null ? null : { expiresAt: parsedState.accessToken.expiresAt } };
    return {
      ...base,
      kind: 'vertex' as const,
      config: { projectId: config.projectId, location: config.location, credentialsSet: hasSecret(config.credentials) },
      manual_models: cloneValue([...manualModels]),
      state,
    };
  },
  serializeFull: (base, upstream, manualModels) => {
    const { config } = assertVertexUpstreamRecord(upstream);
    return {
      ...base,
      kind: 'vertex' as const,
      config: cloneValue(config),
      manual_models: cloneValue([...manualModels]),
      state: upstream.state === null ? null : readVertexUpstreamState(upstream.state),
    };
  },
  serializeBlueprint: base => ({
    ...base,
    kind: 'vertex' as const,
    // Global is the endpoint Google recommends for availability.
    // https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#global-multi-region-and-regional-endpoints
    config: { projectId: '', location: 'global', credentials: '' } satisfies StoredVertexUpstreamConfig,
    manual_models: [] as UpstreamModelConfig[],
    state: null,
  }),
});
