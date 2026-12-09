// OpenAI Codex Search API (`POST /v1/alpha/search`) open wire payload.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L215-L295

export interface AlphaSearchFilters {
  allowed_domains?: string[];
  blocked_domains?: string[];
  [key: string]: unknown;
}

export interface AlphaSearchUserLocation {
  type?: 'approximate';
  city?: string;
  region?: string;
  country?: string;
  timezone?: string;
  [key: string]: unknown;
}

export interface AlphaSearchImageSettings {
  max_results?: number;
  caption?: boolean;
  [key: string]: unknown;
}

export type AlphaSearchContextSize = 'low' | 'medium' | 'high';
export type AlphaSearchExternalWebAccess = boolean | 'cached' | 'indexed' | 'live';
export type AlphaSearchAllowedCaller = 'direct' | 'shell' | 'code_interpreter';

export interface AlphaSearchSettings {
  filters?: AlphaSearchFilters;
  user_location?: AlphaSearchUserLocation;
  search_context_size?: AlphaSearchContextSize;
  image_settings?: AlphaSearchImageSettings;
  allowed_callers?: AlphaSearchAllowedCaller[];
  external_web_access?: AlphaSearchExternalWebAccess;
  [key: string]: unknown;
}

export interface AlphaSearchPayload {
  commands?: Record<string, unknown>;
  settings?: AlphaSearchSettings;
  [key: string]: unknown;
}
