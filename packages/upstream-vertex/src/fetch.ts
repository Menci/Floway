import { type VertexUpstreamConfig, vertexCredentialsOf } from './config.ts';
import { credentialsRequestHeaders, forgetVertexAccessToken, vertexAccessToken } from './credentials.ts';
import { splitVertexModelId } from './model-id.ts';
import type { Fetcher, FetchInit, UpstreamFetchOptions } from '@floway-dev/upstream';

// Global, multi-region, and regional endpoints differ by host; the location
// also appears in the path.
// https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#global-multi-region-and-regional-endpoints
// https://github.com/anthropics/anthropic-sdk-typescript/blob/f48a849913537142498b8d42eb4dd8f9a20196be/packages/vertex-sdk/src/client.ts
const MULTI_REGIONS = new Set(['us', 'eu']);

export const vertexApiBaseUrl = (location: string): string => {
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

// Gemini models are Google's publisher models; streaming selects SSE with a
// query parameter, as on the Gemini API.
// https://docs.cloud.google.com/vertex-ai/docs/reference/rest/v1/projects.locations.publishers.models/streamGenerateContent
export const vertexGeminiUrl = (config: VertexUpstreamConfig, upstreamModelId: string, action: 'streamGenerateContent' | 'countTokens'): string => {
  const { publisher, model } = splitVertexModelId(upstreamModelId);
  const query = action === 'streamGenerateContent' ? '?alt=sse' : '';
  return `${locationUrl(config)}/publishers/${encodeURIComponent(publisher ?? 'google')}/models/${modelPathSegment(model)}:${action}${query}`;
};

// Claude takes the Messages body on rawPredict, with the model in the path;
// token counting is one fixed model resource that reads the model from the body.
// https://github.com/anthropics/anthropic-sdk-typescript/blob/f48a849913537142498b8d42eb4dd8f9a20196be/packages/vertex-sdk/src/client.ts
export const vertexAnthropicMessagesUrl = (config: VertexUpstreamConfig, model: string, stream: boolean): string =>
  `${locationUrl(config)}/publishers/anthropic/models/${modelPathSegment(model)}:${stream ? 'streamRawPredict' : 'rawPredict'}`;

export const vertexAnthropicCountTokensUrl = (config: VertexUpstreamConfig): string =>
  `${locationUrl(config)}/publishers/anthropic/models/count-tokens:rawPredict`;

// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
export const vertexOpenAIChatCompletionsUrl = (config: VertexUpstreamConfig): string =>
  `${locationUrl(config)}/endpoints/openapi/chat/completions`;

export interface VertexFetchOptions extends UpstreamFetchOptions {
  authFetcher: Fetcher;
}

export const vertexFetch = async (
  config: VertexUpstreamConfig,
  url: string,
  init: FetchInit,
  options: VertexFetchOptions,
): Promise<Response> => {
  const credentials = vertexCredentialsOf(config);
  const token = await vertexAccessToken(credentials, options.authFetcher);
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (options.extraHeaders) {
    for (const [key, value] of options.extraHeaders) headers.set(key, value);
  }
  // The credential is the gateway's, so nothing a caller sends replaces it.
  for (const [key, value] of credentialsRequestHeaders(credentials, config.projectId)) headers.set(key, value);
  headers.set('Authorization', `Bearer ${token}`);
  const response = await options.wrapUpstreamCall(() => options.fetcher(url, { ...init, headers }));
  if (response.status === 401) forgetVertexAccessToken(credentials, token);
  return response;
};
