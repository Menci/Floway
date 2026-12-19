import { credentialsProjectId, parseVertexCredentials, type VertexCredentials } from './credentials.ts';
import {
  createSnapshotConfigReader,
  isRecord,
  modelsField,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { assertVertexManualModel } from '@floway-dev/upstream-vertex-shared';

export interface VertexUpstreamConfig {
  // Target Google Cloud project for Vertex resource paths, and fallback quota
  // project when an `authorized_user` credential omits `quota_project_id`.
  projectId: string;
  // `global`, a multi-region, or a regional location such as `us-east5`.
  location: string;
  // Trimmed JSON text of an ADC (`authorized_user`) or service account (`service_account`) document.
  credentials: string;
}

export type VertexUpstreamRecord = UpstreamRecord & {
  kind: 'vertex';
  config: VertexUpstreamConfig;
};

// Project ids are 6-30 characters of lowercase letters, digits, and hyphens,
// optionally behind the `domain:` prefix of a domain-scoped project.
// https://cloud.google.com/resource-manager/docs/creating-managing-projects#identifiers
const PROJECT_ID = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
// A location is one DNS label: it becomes part of the regional host name.
const LOCATION = /^[a-z][a-z0-9-]*[a-z0-9]$/;

const optionalTrimmedString = (value: unknown, label: string): string | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') throw new Error(`Malformed vertex upstream config: ${label} must be a string`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

export const parseVertexUpstreamConfig = (value: unknown): { config: VertexUpstreamConfig; credentials: VertexCredentials } => {
  if (!isRecord(value)) throw new Error('Malformed vertex upstream config: config must be an object');

  const rawCredentials = optionalTrimmedString(value.credentials, 'credentials');
  if (rawCredentials === undefined) throw new Error('Malformed vertex upstream config: credentials is required');
  const credentials = parseVertexCredentials(rawCredentials);

  const location = optionalTrimmedString(value.location, 'location');
  if (location === undefined) throw new Error('Malformed vertex upstream config: location is required');
  if (!LOCATION.test(location)) throw new Error(`Malformed vertex upstream config: location ${location} is not a Vertex AI location`);

  const projectId = optionalTrimmedString(value.projectId, 'projectId') ?? credentialsProjectId(credentials);
  if (projectId === undefined) {
    throw new Error('Malformed vertex upstream config: projectId is required when the credentials name no project');
  }
  if (!PROJECT_ID.test(projectId)) throw new Error(`Malformed vertex upstream config: projectId ${projectId} is not a Google Cloud project id`);

  return { config: { projectId, location, credentials: rawCredentials }, credentials };
};

export const parseVertexUpstreamRecord = (record: UpstreamRecord): { record: VertexUpstreamRecord; credentials: VertexCredentials } => {
  if (record.kind !== 'vertex') throw new Error(`Expected vertex upstream record, got ${record.kind}`);
  const { config, credentials } = parseVertexUpstreamConfig(record.config);
  return { record: { ...record, kind: 'vertex', config }, credentials };
};

export const assertVertexUpstreamRecord = (record: UpstreamRecord): VertexUpstreamRecord =>
  parseVertexUpstreamRecord(record).record;

export const parseVertexUpstreamSnapshot = createSnapshotConfigReader('vertex', parseVertexUpstreamConfig);

// The cached OAuth access token belongs to the stored ADC document, not to
// location or project overrides, so editing anything else preserves it.
export const vertexStateSurvivesConfigChange = (previous: unknown, next: VertexUpstreamConfig): boolean =>
  parseVertexUpstreamConfig(previous).config.credentials === next.credentials;

export const validateVertexManualModels = (value: unknown): UpstreamModelConfig[] => {
  const models = modelsField(value, 'vertex');
  if (models.length === 0) throw new Error('Malformed vertex upstream config: models must be a non-empty array');
  // Vertex AI serves decision models through its own Decisions API, a fixed
  // dialect, so an operator-supplied target could only contradict the provider.
  if (models.some(model => model.kind === 'decision' && model.decisionTarget !== undefined)) {
    throw new Error('Malformed vertex upstream config: decision target is not configurable on this upstream');
  }
  for (const model of models) {
    try {
      assertVertexManualModel(model);
    } catch (cause) {
      throw new Error(`Malformed vertex upstream config: ${(cause as Error).message}`, { cause });
    }
  }
  return models;
};
