import type { VertexUpstreamConfig } from './config.ts';
import { credentialsRequestHeaders, ensureVertexAccessToken, invalidateVertexAccessToken, type VertexCredentials } from './credentials.ts';
import { splitVertexModelId } from './model-id.ts';
import type { FetchInit, UpstreamFetchOptions, UpstreamRuntimeRepo } from '@floway-dev/upstream';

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
  repo: UpstreamRuntimeRepo;
}

const buildHeaders = (
  config: VertexUpstreamConfig,
  credentials: VertexCredentials,
  init: FetchInit,
  extraHeaders: UpstreamFetchOptions['extraHeaders'],
  token: string,
): Headers => {
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json');
  if (extraHeaders) {
    for (const [key, value] of extraHeaders) headers.set(key, value);
  }
  // The credential is the gateway's, so nothing a caller sends replaces it.
  for (const [key, value] of credentialsRequestHeaders(credentials, config.projectId)) headers.set(key, value);
  headers.set('Authorization', `Bearer ${token}`);
  return headers;
};

export const vertexFetch = async (
  upstreamId: string,
  config: VertexUpstreamConfig,
  credentials: VertexCredentials,
  url: string,
  init: FetchInit,
  options: VertexFetchOptions,
): Promise<Response> => {
  const dispatch = (token: string) => {
    const headers = buildHeaders(config, credentials, init, options.extraHeaders, token);
    return options.wrapUpstreamCall(() => options.fetcher(url, { ...init, headers }));
  };

  const ensured = await ensureVertexAccessToken({ upstreamId, credentials, fetcher: options.fetcher, repo: options.repo });
  const response = await dispatch(ensured.entry.token);
  if (response.status !== 401) return response;

  await invalidateVertexAccessToken({ upstreamId, rejectedToken: ensured.entry.token, repo: options.repo });
  if (ensured.freshlyMinted) return response;

  // Cached token rejected; release the 401 body and retry once with a freshly
  // minted token. If the retry also returns 401, surface it verbatim.
  await response.body?.cancel();
  const refreshed = await ensureVertexAccessToken({ upstreamId, credentials, fetcher: options.fetcher, repo: options.repo });
  const retryResponse = await dispatch(refreshed.entry.token);
  if (retryResponse.status === 401) {
    await invalidateVertexAccessToken({ upstreamId, rejectedToken: refreshed.entry.token, repo: options.repo });
  }
  return retryResponse;
};
