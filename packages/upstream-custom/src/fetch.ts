import type { CustomAuthStyle, CustomPathOverrideKey, CustomUpstreamConfig } from './config.ts';
import { joinBaseAndPath, type Fetcher } from '@floway-dev/upstream';

// https://docs.anthropic.com/en/api/versioning
export const ANTHROPIC_VERSION = '2023-06-01';

// Each endpoint key names a canonical path fragment. Most resolve to
// `/v1<key>`; pathOverrides (see config.ts) replace the whole path one-for-one.
// The messages count-tokens and responses compact endpoints append a suffix to
// their parent's resolved path so an override of the parent ripples down to
// both.
// `/v1beta/models` is the one path whose default is not `/v1<key>`: Gemini's
// per-model actions hang off the model-collection root, and `v1beta` is the
// version every current SDK defaults to. It governs generation only; the
// catalog listing keeps its own fetch toggle, because a Gemini-compatible
// upstream commonly answers `/v1/models` in the OpenAI shape.
const DEFAULT_CUSTOM_PATHS: Readonly<Record<CustomPathOverrideKey, string>> = {
  '/completions': '/v1/completions',
  '/chat/completions': '/v1/chat/completions',
  '/responses': '/v1/responses',
  '/messages': '/v1/messages',
  '/v1beta/models': '/v1beta/models',
  '/embeddings': '/v1/embeddings',
  '/alpha/search': '/v1/alpha/search',
  '/images/generations': '/v1/images/generations',
  '/images/edits': '/v1/images/edits',
  '/audio/transcriptions': '/v1/audio/transcriptions',
};

export const customPathFor = (config: CustomUpstreamConfig, key: CustomPathOverrideKey): string =>
  config.pathOverrides?.[key] ?? DEFAULT_CUSTOM_PATHS[key];

export const customEndpointUrl = (config: CustomUpstreamConfig, key: CustomPathOverrideKey, suffix = ''): string =>
  joinBaseAndPath(config.baseUrl, `${customPathFor(config, key)}${suffix}`);

// Gemini's native surface puts the model id and the action in the path and
// selects SSE with a query parameter; the body carries neither. `modelId`
// arrives already stripped of any `models/` prefix.
// https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
export const customGeminiUrl = (
  config: CustomUpstreamConfig,
  modelId: string,
  action: 'streamGenerateContent' | 'countTokens',
): string => {
  const query = action === 'streamGenerateContent' ? '?alt=sse' : '';
  return joinBaseAndPath(
    config.baseUrl,
    `${customPathFor(config, '/v1beta/models')}/${encodeURIComponent(modelId)}:${action}${query}`,
  );
};

const plainAuthHeaders = (config: CustomUpstreamConfig, authStyle: CustomAuthStyle): [string, string][] => {
  if (config.apiKey === '') return [];
  if (authStyle === 'x-api-key') {
    return [
      ['x-api-key', config.apiKey],
      ['anthropic-version', ANTHROPIC_VERSION],
    ];
  }
  if (authStyle === 'x-goog-api-key') {
    return [['x-goog-api-key', config.apiKey]];
  }
  return [['Authorization', `Bearer ${config.apiKey}`]];
};

// /models lives on its own fetch toggle (see config.modelsFetch), not in
// pathOverrides. It uses the fetch-specific auth style because the endpoint
// itself carries no protocol identity.
// `pageToken` continues a paginated catalog; only Gemini's listing pages.
export const customFetchModels = (
  config: CustomUpstreamConfig,
  fetcher: Fetcher,
  pageToken?: string,
): Promise<Response> => {
  const basePath = config.modelsFetch.endpoint ?? '/v1/models';
  const path = pageToken === undefined
    ? basePath
    : `${basePath}${basePath.includes('?') ? '&' : '?'}pageToken=${encodeURIComponent(pageToken)}`;
  return fetcher(joinBaseAndPath(config.baseUrl, path), {
    method: 'GET',
    headers: plainAuthHeaders(config, config.modelsFetch.authStyle),
  });
};
