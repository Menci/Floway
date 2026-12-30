import type { CustomPathOverrideKey, CustomUpstreamConfig } from './config.ts';
import type { Fetcher, FetchInit } from '@floway-dev/http';
import { joinBaseAndPath } from '@floway-dev/upstream';
import { defaultCustomModelsFetchEndpoint } from '@floway-dev/upstream-custom-shared';

// https://docs.anthropic.com/en/api/versioning
export const ANTHROPIC_VERSION = '2023-06-01';

// Each endpoint key names a canonical path fragment. Most resolve to
// `/v1<key>`; pathOverrides (see config.ts) replace the whole path one-for-one.
// The messages count-tokens, responses compact, and responses input-tokens
// endpoints append a suffix to their parent's resolved path so an override of
// the parent ripples down to them.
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
  '/audio/speech': '/v1/audio/speech',
  '/audio/transcriptions': '/v1/audio/transcriptions',
};

export const pathOverrideFor = (config: CustomUpstreamConfig, key: CustomPathOverrideKey): string =>
  config.pathOverrides?.[key] ?? DEFAULT_CUSTOM_PATHS[key];

const trimTrailingSlashes = (path: string): string => path.replace(/\/+$/, '');

export const derivedPathFor = (
  config: CustomUpstreamConfig,
  key: CustomPathOverrideKey,
  suffix: string,
): string => `${trimTrailingSlashes(pathOverrideFor(config, key))}${suffix}`;

// A catalog may name a model `models/{id}`, as Google's does; the action path
// takes the bare id. Strip a single leading `models/` and reject empty ids so
// malformed model configs fail loudly before sending a broken URL.
export const geminiModelIdOf = (upstreamModelId: string): string => {
  const stripped = upstreamModelId.startsWith('models/')
    ? upstreamModelId.slice('models/'.length)
    : upstreamModelId;
  if (stripped.trim() === '') {
    throw new Error(`Invalid Gemini upstream model id: ${JSON.stringify(upstreamModelId)}`);
  }
  return stripped;
};

// Gemini's native surface puts the model id and the action in the path and
// selects SSE with a query parameter; the body carries neither. `modelId`
// arrives already stripped of any `models/` prefix.
// https://ai.google.dev/api/generate-content#method:-models.streamgeneratecontent
export const geminiGenerateContentPath = (
  config: CustomUpstreamConfig,
  modelId: string,
  action: 'streamGenerateContent' | 'countTokens',
): string => {
  const query = action === 'streamGenerateContent' ? '?alt=sse' : '';
  const basePath = trimTrailingSlashes(pathOverrideFor(config, '/v1beta/models'));
  return `${basePath}/${encodeURIComponent(modelId)}:${action}${query}`;
};

const hasHeaderLine = (lines: readonly (readonly [string, string])[], name: string): boolean =>
  lines.some(([candidate]) => candidate.toLowerCase() === name);

const replaceHeaderLine = (lines: [string, string][], name: string, value: string): void => {
  const kept = lines.filter(([candidate]) => candidate.toLowerCase() !== name.toLowerCase());
  lines.length = 0;
  lines.push(...kept, [name, value]);
};

export interface CustomModelsPageCursor {
  readonly param: 'pageToken' | 'after_id' | 'after';
  readonly value: string;
}

const withModelsCursor = (basePath: string, cursor: CustomModelsPageCursor): string => {
  const queryIndex = basePath.indexOf('?');
  if (queryIndex === -1) {
    return `${basePath}?${cursor.param}=${encodeURIComponent(cursor.value)}`;
  }
  const pathname = basePath.slice(0, queryIndex);
  const params = new URLSearchParams(basePath.slice(queryIndex + 1));
  params.set(cursor.param, cursor.value);
  return `${pathname}?${params.toString()}`;
};

// /models lives on its own fetch toggle (see config.modelsFetch), not in
// pathOverrides. It uses the fetch-specific auth style because the endpoint
// itself carries no protocol identity.
// `cursor` continues a paginated catalog with the listing's query parameter:
// Gemini `pageToken`, Anthropic `after_id`, or OpenAI `after`.
export const customFetchModels = async (
  config: CustomUpstreamConfig,
  init: FetchInit,
  fetcher: Fetcher,
  cursor?: CustomModelsPageCursor,
): Promise<Response> => {
  const { authStyle } = config.modelsFetch;
  const basePath = config.modelsFetch.endpoint ?? defaultCustomModelsFetchEndpoint(authStyle);
  const path = cursor === undefined ? basePath : withModelsCursor(basePath, cursor);
  const headers: [string, string][] = init.headers ? [...new Headers(init.headers)] : [];
  if (config.apiKey !== '' && authStyle === 'x-api-key') {
    replaceHeaderLine(headers, 'x-api-key', config.apiKey);
    if (!hasHeaderLine(headers, 'anthropic-version')) headers.push(['anthropic-version', ANTHROPIC_VERSION]);
  } else if (config.apiKey !== '' && authStyle === 'bearer') {
    replaceHeaderLine(headers, 'Authorization', `Bearer ${config.apiKey}`);
  } else if (config.apiKey !== '' && authStyle === 'x-goog-api-key') {
    replaceHeaderLine(headers, 'x-goog-api-key', config.apiKey);
  }
  return await fetcher(joinBaseAndPath(config.baseUrl, path), { ...init, headers });
};
