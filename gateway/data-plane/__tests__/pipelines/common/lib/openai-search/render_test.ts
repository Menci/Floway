import { expect, test } from 'vitest';

import {
  isOpenAISearchOperation,
  parseOpenAISearchCommands,
} from '../../../../../src/pipelines/common/lib/openai-search/commands.ts';
import { renderAlphaSearchOutput } from '../../../../../src/pipelines/common/lib/openai-search/render.ts';
import { openAISearchRequestOptions } from '../../../../../src/pipelines/common/lib/openai-search/settings.ts';

test('keeps diagnostics out of execution without shifting subsequent IDs or reordering Alpha output', () => {
  const { commands } = parseOpenAISearchCommands({
    search_query: [{}, { q: 'valid', domains: ['site.test'], recency: 3 }],
    open: [{ ref_id: 'turn1' }],
    find: [{ ref_id: 'https://site.test' }],
  });
  expect(commands.filter(isOpenAISearchOperation)).toEqual([{ kind: 'search', id: 1, query: 'valid', domains: ['site.test'], recencyDays: 3 }]);
  const output = renderAlphaSearchOutput(commands, {
    outcomes: [{ operationId: 1, status: 'ok', value: { kind: 'search', hits: [] } }],
  });
  expect(output).toMatch(/"q".*valid.*turn1.*pattern/s);
});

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
