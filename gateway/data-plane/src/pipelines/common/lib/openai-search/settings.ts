import type { SearchFilters, SearchRequestIR } from '@floway-dev/gateway-web-search';
import {
  isOpenAIAlphaSearchContextSize,
  isOpenAIAlphaSearchResponseLength,
  type OpenAIAlphaSearchContextSize,
  type OpenAIAlphaSearchResponseLength,
  type OpenAIAlphaSearchSettings,
} from '@floway-dev/protocols/openai-alpha-search';
import type { OpenAIResponsesWebSearchTool } from '@floway-dev/protocols/openai-responses';

// Search-context-size → result-count mapping. Approximates the ~40 results
// native hosted web_search returns regardless of search_context_size;
// backends bill per call, so larger result sets only multiply upstream
// context-window cost. `medium` is the native default (matches openai-python
// `WebSearchTool.search_context_size` docstring: "Defaults to 'medium'").
//   https://github.com/openai/openai-python/blob/f16fbbd2bd25dc1ff150b5f78dbd15ff6bab6d91/src/openai/types/responses/web_search_tool.py#L65-L70
export const CONTEXT_SIZE_TO_MAX_RESULTS: Record<OpenAIAlphaSearchContextSize, number> = {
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

export interface OpenAISearchSettings {
  readonly filters: SearchFilters;
  readonly maxResults: number;
}

export const localSearchSettings = (
  settings: OpenAIAlphaSearchSettings | OpenAIResponsesWebSearchTool | undefined,
): OpenAISearchSettings => {
  const size = settings?.search_context_size ?? DEFAULT_SEARCH_CONTEXT_SIZE;
  if (!isOpenAIAlphaSearchContextSize(size)) throw new Error(`Unvalidated search_context_size '${size}'`);
  const loc = settings?.user_location;
  const access = settings?.external_web_access;
  return {
    filters: {
      ...(settings?.filters?.allowed_domains?.length ? { allowedDomains: settings.filters.allowed_domains } : {}),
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
      ...(access === undefined ? {} : { access: typeof access === 'boolean' ? (access ? 'live' : 'cached') : access }),
    },
    maxResults: CONTEXT_SIZE_TO_MAX_RESULTS[size],
  };
};

// Only Responses preview tools ignore external_web_access. Alpha settings
// are open objects and may contain an unrelated extension named "type".
// https://developers.openai.com/api/docs/guides/tools-web-search
export const localHostedSearchSettings = (tool: OpenAIResponsesWebSearchTool): OpenAISearchSettings => {
  if (tool.type !== 'web_search_preview' && tool.type !== 'web_search_preview_2025_03_11') return localSearchSettings(tool);
  const { external_web_access: _ignored, ...settings } = tool;
  return localSearchSettings(settings);
};

export const searchOptionsForCall = (
  settings: OpenAISearchSettings,
  responseLength: unknown,
): Pick<SearchRequestIR, 'filters' | 'limits'> => ({
  filters: settings.filters,
  limits: {
    maxResults: isOpenAIAlphaSearchResponseLength(responseLength)
      ? maxResultsForResponseLength(responseLength)
      : settings.maxResults,
  },
});
