import { z } from 'zod';

import {
  maxResultsForContextSize,
  type WebSearchFilters,
} from '../../local-web-search/lib/operations.ts';

const domainListSchema = z.array(z.string());

// OpenAI Codex SearchSettings shape; looseObject keeps future fields intact for passthrough.
// https://github.com/openai/codex/blob/2f19a57704fb7b1db032bc38cf995034254eaebb/codex-rs/codex-api/src/search.rs#L215-L295
const searchSettingsSchema = z.looseObject({
  filters: z.looseObject({
    allowed_domains: domainListSchema.nullish(),
    blocked_domains: domainListSchema.nullish(),
  }).nullish(),
  user_location: z.looseObject({
    type: z.literal('approximate').nullish(),
    city: z.string().nullish(),
    region: z.string().nullish(),
    country: z.string().nullish(),
    timezone: z.string().nullish(),
  }).nullish(),
  search_context_size: z.enum(['low', 'medium', 'high']).nullish(),
  image_settings: z.looseObject({
    max_results: z.number().int().nonnegative().nullish(),
    caption: z.boolean().nullish(),
  }).nullish(),
  allowed_callers: z.array(z.string()).nullish(),
  external_web_access: z.union([
    z.boolean(),
    z.string(),
  ]).nullish(),
});

export const alphaSearchRequestSchema = z.looseObject({
  commands: z.looseObject({}).nullish(),
  settings: searchSettingsSchema.nullish(),
});

export type AlphaSearchRequest = z.infer<typeof alphaSearchRequestSchema>;

export const filtersFromAlphaSearchSettings = (
  settings: AlphaSearchRequest['settings'],
): WebSearchFilters => {
  const filters: WebSearchFilters = {
    maxResults: maxResultsForContextSize(settings?.search_context_size ?? undefined),
  };
  if (settings?.filters?.allowed_domains != null) {
    filters.allowedDomains = settings.filters.allowed_domains;
  }
  if (settings?.filters?.blocked_domains != null) {
    filters.blockedDomains = settings.filters.blocked_domains;
  }
  const loc = settings?.user_location;
  if (loc != null && (loc.city != null || loc.region != null || loc.country != null || loc.timezone != null)) {
    filters.userLocation = {
      ...(loc.city != null ? { city: loc.city } : {}),
      ...(loc.region != null ? { region: loc.region } : {}),
      ...(loc.country != null ? { country: loc.country } : {}),
      ...(loc.timezone != null ? { timezone: loc.timezone } : {}),
    };
  }
  return filters;
};
