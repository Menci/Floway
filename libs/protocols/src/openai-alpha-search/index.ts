import type { MaybeRaw } from '@floway-dev/json-shared';

// OpenAI Codex Search API (`POST /v1/alpha/search`) open wire contract.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L215-L295
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/ext/web-search/web_run_description.md#L25-L27

export const OPENAI_ALPHA_SEARCH_CONTEXT_SIZES = ['low', 'medium', 'high'] as const;
export type OpenAIAlphaSearchContextSize = typeof OPENAI_ALPHA_SEARCH_CONTEXT_SIZES[number];

const CONTEXT_SIZE_SET: ReadonlySet<string> = new Set(OPENAI_ALPHA_SEARCH_CONTEXT_SIZES);

export const isOpenAIAlphaSearchContextSize = (value: unknown): value is OpenAIAlphaSearchContextSize =>
  typeof value === 'string' && CONTEXT_SIZE_SET.has(value);

export const OPENAI_ALPHA_SEARCH_RESPONSE_LENGTHS = ['short', 'medium', 'long'] as const;
export type OpenAIAlphaSearchResponseLength = typeof OPENAI_ALPHA_SEARCH_RESPONSE_LENGTHS[number];

const RESPONSE_LENGTH_SET: ReadonlySet<string> = new Set(OPENAI_ALPHA_SEARCH_RESPONSE_LENGTHS);

export const isOpenAIAlphaSearchResponseLength = (value: unknown): value is OpenAIAlphaSearchResponseLength =>
  typeof value === 'string' && RESPONSE_LENGTH_SET.has(value);

export interface OpenAIAlphaSearchFilters {
  allowed_domains?: string[];
  blocked_domains?: string[];
  [key: string]: unknown;
}

export interface OpenAIAlphaSearchUserLocation {
  type?: 'approximate';
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
  [key: string]: unknown;
}

export interface OpenAIAlphaSearchImageSettings {
  max_results?: MaybeRaw<number>;
  caption?: boolean;
  [key: string]: unknown;
}

export type OpenAIAlphaSearchExternalWebAccess = boolean | 'cached' | 'indexed' | 'live';
export type OpenAIAlphaSearchAllowedCaller = 'direct' | 'shell' | 'code_interpreter';

export interface OpenAIAlphaSearchSettings {
  filters?: OpenAIAlphaSearchFilters;
  user_location?: OpenAIAlphaSearchUserLocation;
  search_context_size?: OpenAIAlphaSearchContextSize;
  image_settings?: OpenAIAlphaSearchImageSettings;
  allowed_callers?: OpenAIAlphaSearchAllowedCaller[];
  external_web_access?: OpenAIAlphaSearchExternalWebAccess;
  [key: string]: unknown;
}

export interface OpenAIAlphaSearchPayload {
  id?: string;
  commands?: Record<string, unknown>;
  settings?: OpenAIAlphaSearchSettings;
  [key: string]: unknown;
}
