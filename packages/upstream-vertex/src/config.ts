import { credentialsProjectId, parseVertexCredentials, type VertexCredentials } from './credentials.ts';
import { assertAnthropicPublisher, assertVertexModelId } from './model-id.ts';
import type { ModelEndpointKey } from '@floway-dev/protocols/common';
import { type UpstreamModelConfig, type UpstreamRecord, isRecord, modelsField } from '@floway-dev/upstream';

export interface VertexUpstreamConfig {
  // The Google Cloud project whose Vertex AI quota serves the calls.
  projectId: string;
  // `global`, a multi-region (`us`, `eu`), or a region such as `us-east5`.
  location: string;
  // The verbatim text of application_default_credentials.json.
  credentials: string;
}

export type VertexUpstreamRecord = UpstreamRecord & {
  kind: 'vertex';
  config: VertexUpstreamConfig;
};

// Project ids are 6-30 characters of lowercase letters, digits, and hyphens,
// optionally behind the `domain:` prefix of a domain-scoped project.
// https://cloud.google.com/resource-manager/docs/creating-managing-projects#identifying_projects
const PROJECT_ID = /^(?:[a-z0-9.-]+:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
// A location is one DNS label: it becomes part of the regional host name.
const LOCATION = /^[a-z][a-z0-9-]*[a-z0-9]$/;

const optionalTrimmedString = (value: unknown, label: string): string | undefined => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw new Error(`Malformed vertex upstream config: ${label} must be a string`);
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
};

export const parseVertexUpstreamConfig = (value: unknown): VertexUpstreamConfig => {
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

  return { projectId, location, credentials: rawCredentials };
};

export const assertVertexUpstreamRecord = (record: UpstreamRecord): VertexUpstreamRecord => {
  if (record.kind !== 'vertex') throw new Error(`Expected vertex upstream record, got ${record.kind}`);
  return { ...record, kind: 'vertex', config: parseVertexUpstreamConfig(record.config) };
};

export const vertexCredentialsOf = (config: VertexUpstreamConfig): VertexCredentials => parseVertexCredentials(config.credentials);

// The Vertex surfaces this upstream calls: Gemini's own generateContent, the
// Anthropic Messages wire on Claude's rawPredict, and the OpenAI-compatible
// Chat Completions endpoint.
export const VERTEX_ENDPOINTS: readonly ModelEndpointKey[] = ['geminiGenerateContent', 'anthropicMessages', 'openaiChatCompletions'];

export const validateVertexManualModels = (value: unknown): UpstreamModelConfig[] => {
  const models = modelsField(value, 'vertex');
  if (models.length === 0) throw new Error('Malformed vertex upstream config: models must be a non-empty array');
  for (const model of models) {
    try {
      assertVertexModelId(model.upstreamModelId);
    } catch (cause) {
      throw new Error(`Malformed vertex upstream config: ${(cause as Error).message}`, { cause });
    }
    const unsupported = Object.keys(model.endpoints).filter(key => !VERTEX_ENDPOINTS.includes(key as ModelEndpointKey));
    if (unsupported.length > 0) {
      throw new Error(`Malformed vertex upstream config: model ${model.upstreamModelId} declares ${unsupported.join(', ')}; Vertex AI serves only ${VERTEX_ENDPOINTS.join(', ')}`);
    }
    if (model.kind !== 'chat') {
      throw new Error(`Malformed vertex upstream config: model ${model.upstreamModelId} has kind ${model.kind}; Vertex AI serves only chat models`);
    }
    if (model.endpoints.anthropicMessages !== undefined) {
      try {
        assertAnthropicPublisher(model.upstreamModelId);
      } catch (cause) {
        throw new Error(`Malformed vertex upstream config: ${(cause as Error).message}`, { cause });
      }
    }
  }
  return models;
};
