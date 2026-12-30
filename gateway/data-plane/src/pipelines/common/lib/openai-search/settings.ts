import type { SearchRequestIR } from '@floway-dev/gateway-web-search';
import { readSafeJsonInteger, type MaybeRaw } from '@floway-dev/json-shared';
import {
  isOpenAIAlphaSearchResponseLength,
  type OpenAIAlphaSearchContextSize,
  type OpenAIAlphaSearchResponseLength,
} from '@floway-dev/protocols/openai-alpha-search';

// Search-context-size → result-count mapping. Approximates the ~40 results
// native hosted web_search returns regardless of search_context_size;
// backends bill per call, so larger result sets only multiply upstream
// context-window cost. `medium` is the native default (matches openai-python
// `WebSearchTool.search_context_size` docstring: "Defaults to 'medium'").
//   https://github.com/openai/openai-python/blob/f16fbbd2bd25dc1ff150b5f78dbd15ff6bab6d91/src/openai/types/responses/web_search_tool.py#L65-L70
const CONTEXT_SIZE_TO_MAX_RESULTS: Record<OpenAIAlphaSearchContextSize, number> = {
  low: 10,
  medium: 20,
  high: 40,
};

export const DEFAULT_SEARCH_CONTEXT_SIZE: OpenAIAlphaSearchContextSize = 'medium';

// Codex documents `response_length` as the result-count control.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/ext/web-search/web_run_description.md#L25-L27
// Probes against gpt-6-luna show `medium` and an omitted value produce an
// identical result set. `short` trims both the result count and the rendered
// text, while `long` keeps the `medium` count and expands each result's text.
// The local adapters express that ranking budget as a result-count cap; the
// numbers reuse the context-size slots and are caps, not a promise that a
// provider returns exactly that many hits.
const maxResultsForResponseLength = (length: OpenAIAlphaSearchResponseLength): number => {
  switch (length) {
  case 'short': return CONTEXT_SIZE_TO_MAX_RESULTS.low;
  case 'medium': return CONTEXT_SIZE_TO_MAX_RESULTS.medium;
  case 'long': return CONTEXT_SIZE_TO_MAX_RESULTS.high;
  }
};

interface OpenAISearchSettingsInput {
  readonly search_context_size?: OpenAIAlphaSearchContextSize | null | undefined;
  readonly image_settings?: { readonly max_results?: MaybeRaw<number> } | null | undefined;
  readonly user_location?: {
    readonly city?: string | null | undefined;
    readonly region?: string | null | undefined;
    readonly country?: string | null | undefined;
    readonly timezone?: string | null | undefined;
  } | null | undefined;
  readonly filters?: {
    readonly allowed_domains?: readonly string[] | null | undefined;
    readonly blocked_domains?: readonly string[] | null | undefined;
  } | null | undefined;
  readonly external_web_access?: boolean | string | null | undefined;
}

export const openAISearchRequestOptions = (
  settings: OpenAISearchSettingsInput | undefined,
  responseLength: unknown,
): Required<Pick<SearchRequestIR, 'filters' | 'limits'>> => {
  const size = settings?.search_context_size ?? DEFAULT_SEARCH_CONTEXT_SIZE;
  const maxImageResults = readSafeJsonInteger(settings?.image_settings?.max_results);
  const loc = settings?.user_location;
  const access = settings?.external_web_access;
  const indexOnly = access === false || access === 'cached' || access === 'indexed';
  return {
    filters: {
      ...(settings?.filters?.allowed_domains != null ? { allowedDomains: settings.filters.allowed_domains } : {}),
      ...(settings?.filters?.blocked_domains?.length ? { blockedDomains: settings.filters.blocked_domains } : {}),
      ...(loc && (loc.city != null || loc.region != null || loc.country != null || loc.timezone != null)
        ? {
            userLocation: {
              ...(loc.city != null ? { city: loc.city } : {}),
              ...(loc.region != null ? { region: loc.region } : {}),
              ...(loc.country != null ? { country: loc.country } : {}),
              ...(loc.timezone != null ? { timezone: loc.timezone } : {}),
            },
          }
        : {}),
      ...(indexOnly ? { indexOnly: true } : {}),
    },
    limits: {
      ...(maxImageResults === undefined ? {} : { maxImageResults }),
      maxResults: isOpenAIAlphaSearchResponseLength(responseLength)
        ? maxResultsForResponseLength(responseLength)
        : CONTEXT_SIZE_TO_MAX_RESULTS[size],
    },
  };
};
