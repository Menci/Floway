import { expect, test } from 'vitest';

import { openAISearchRequestOptions } from '../../../../../src/pipelines/common/lib/openai-search/settings.ts';

test('normalizes OpenAI search settings into index-only and domain filters', () => {
  expect(openAISearchRequestOptions({
    search_context_size: 'high',
    user_location: { country: 'JP', city: 'Tokyo' },
    filters: { blocked_domains: ['example.com'] },
    external_web_access: false,
  }, undefined)).toEqual({
    filters: { indexOnly: true, userLocation: { country: 'JP', city: 'Tokyo' }, blockedDomains: ['example.com'] },
    limits: { maxResults: 40 },
  });
  expect(openAISearchRequestOptions({ filters: { allowed_domains: [], blocked_domains: [] } }, undefined).filters).toEqual({ allowedDomains: [] });
});
