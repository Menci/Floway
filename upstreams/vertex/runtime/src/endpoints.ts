import type { VertexUpstreamConfig } from './config.ts';
import { splitVertexModelId } from '@floway-dev/upstream-vertex-shared';

// https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#global-multi-region-and-regional-endpoints
// https://github.com/anthropics/anthropic-sdk-typescript/blob/f48a849913537142498b8d42eb4dd8f9a20196be/packages/vertex-sdk/src/client.ts
const MULTI_REGIONS = new Set(['us', 'eu']);

const vertexApiBaseUrl = (location: string): string => {
  if (location === 'global') return 'https://aiplatform.googleapis.com/v1';
  if (MULTI_REGIONS.has(location)) return `https://aiplatform.${location}.rep.googleapis.com/v1`;
  return `https://${location}-aiplatform.googleapis.com/v1`;
};

const locationUrl = (config: VertexUpstreamConfig): string =>
  `${vertexApiBaseUrl(config.location)}/projects/${config.projectId}/locations/${config.location}`;

// `@` separates a Claude model from its snapshot date in Vertex model ids and
// is a legal path character, so it is sent as written.
// https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#api-model-ids
const modelPathSegment = (model: string): string => encodeURIComponent(model).replace(/%40/g, '@');

// https://docs.cloud.google.com/vertex-ai/docs/reference/rest/v1/projects.locations.publishers.models/streamGenerateContent
export const vertexGeminiUrl = (
  config: VertexUpstreamConfig,
  upstreamModelId: string,
  action: 'streamGenerateContent' | 'countTokens',
): string => {
  const { publisher, model } = splitVertexModelId(upstreamModelId);
  const query = action === 'streamGenerateContent' ? '?alt=sse' : '';
  return `${locationUrl(config)}/publishers/${encodeURIComponent(publisher ?? 'google')}/models/${modelPathSegment(model)}:${action}${query}`;
};

// Claude takes the Messages body on streamRawPredict, with the model in the
// path; token counting is one fixed model resource that reads the model from
// the body.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/f48a849913537142498b8d42eb4dd8f9a20196be/packages/vertex-sdk/src/client.ts
export const vertexAnthropicMessagesUrl = (config: VertexUpstreamConfig, model: string): string =>
  `${locationUrl(config)}/publishers/anthropic/models/${modelPathSegment(model)}:streamRawPredict`;

export const vertexAnthropicCountTokensUrl = (config: VertexUpstreamConfig): string =>
  `${locationUrl(config)}/publishers/anthropic/models/count-tokens:rawPredict`;

// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
export const vertexOpenAIChatCompletionsUrl = (config: VertexUpstreamConfig): string =>
  `${locationUrl(config)}/endpoints/openapi/chat/completions`;
