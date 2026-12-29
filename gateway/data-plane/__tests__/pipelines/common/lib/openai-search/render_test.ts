import { expect, test } from 'vitest';

import {
  isLocalOperation,
  parseWebSearchOperations,
  type LocalOperation,
} from '../../../../../src/pipelines/common/lib/openai-search/commands.ts';
import {
  projectResponsesSearch,
  renderAlphaSearchOutput,
  renderWebSearchCallOutput,
} from '../../../../../src/pipelines/common/lib/openai-search/render.ts';
import { localHostedSearchSettings, searchOptionsForCall } from '../../../../../src/pipelines/common/lib/openai-search/settings.ts';
import type { SearchResultIR } from '@floway-dev/gateway-web-search';

const commandsFor = (commands: Record<string, unknown>) => parseWebSearchOperations(commands).ops;

test('keeps diagnostics out of execution without shifting subsequent IDs or reordering Alpha output', () => {
  const commands = commandsFor({
    search_query: [{}, { q: 'valid', domains: ['site.test'], recency: 3 }],
    open: [{ ref_id: 'turn1' }],
    find: [{ ref_id: 'https://site.test' }],
  });
  expect(commands.filter(isLocalOperation)).toEqual([{ kind: 'search', id: 1, query: 'valid', domains: ['site.test'], recencyDays: 3 }]);
  const output = renderAlphaSearchOutput(commands, {
    outcomes: [{ operationId: 1, status: 'ok', value: { kind: 'search', hits: [] } }],
  });
  expect(output).toMatch(/"q".*valid.*turn1.*pattern/s);
  expect(projectResponsesSearch([commands[2]!], { outcomes: [] }, true).action).toMatchObject({ type: 'search', query: 'turn1' });
  expect(projectResponsesSearch([commands[3]!], { outcomes: [] }, true).action).toEqual({
    type: 'find_in_page', url: 'https://site.test', pattern: '',
  });
});

test('preserves tool settings and applies cached access only to non-preview tools', () => {
  const settings = localHostedSearchSettings({
    type: 'web_search',
    search_context_size: 'high',
    user_location: { country: 'JP', city: 'Tokyo' },
    filters: { blocked_domains: ['example.com'] },
    external_web_access: false,
  });
  expect(searchOptionsForCall(settings, undefined)).toEqual({
    filters: { access: 'cached', userLocation: { country: 'JP', city: 'Tokyo' }, blockedDomains: ['example.com'] },
    limits: { maxResults: 40 },
  });
  expect(localHostedSearchSettings({ type: 'web_search_preview', external_web_access: false }).filters.access).toBeUndefined();
  expect(localHostedSearchSettings({ type: 'web_search', filters: { allowed_domains: [], blocked_domains: [] } }).filters).toEqual({});
});

test('renders query failures only at the protocol boundary, and clips results without splitting surrogate pairs', () => {
  const commands = commandsFor({ search_query: [{ q: 'one' }, { q: 'two' }] });
  const prefix = 'x'.repeat(2047);
  const raw = `${prefix}🍏end`;
  const hit = { url: 'https://example.com', title: 'Example', content: [{ type: 'text' as const, text: raw }] };
  const result: SearchResultIR<LocalOperation> = {
    outcomes: [
      { status: 'ok', operationId: 0, value: { kind: 'search', hits: [hit] } },
      { status: 'failed', operationId: 1, scope: 'operation', error: { code: 'unavailable' } },
    ],
  };
  const data = projectResponsesSearch(commands, result, true);
  expect(data.action).toMatchObject({ sources: [{ type: 'url', url: hit.url }] });
  expect(data.results).toMatchObject([
    { url: hit.url, snippet: `${prefix}…` },
    { url: '', snippet: expect.stringContaining('unavailable') },
  ]);
  expect(hit.content[0]?.text).toBe(raw);
  expect(renderWebSearchCallOutput({ ...data, outputText: '' })).toBe('');
});

test('reports empty sources uniformly for skipped queries and omits sources on configuration failure', () => {
  const commands = commandsFor({ search_query: [{ q: 'a' }, { q: 'b' }] });
  const skipped = commands.map((_, operationId) => ({ status: 'skipped', reason: 'empty-domain-intersection', operationId } as const));
  const single = projectResponsesSearch(commands.slice(0, 1), { outcomes: skipped.slice(0, 1) }, true);
  expect(single.action).toHaveProperty('sources', []);
  expect(projectResponsesSearch(commands, { outcomes: skipped }, true).action).toHaveProperty('sources', []);
  const unavailable = commands.map((_, operationId) => ({
    status: 'failed', scope: 'configuration', error: { code: 'unavailable', message: 'not configured' }, operationId,
  } as const));
  const data = projectResponsesSearch(commands, { outcomes: unavailable }, true);
  expect(data.action).not.toHaveProperty('sources');
  expect(data.results).toHaveLength(1);
  const mixed = projectResponsesSearch(commands, { outcomes: [skipped[0]!, unavailable[1]!] }, true);
  expect(mixed).toEqual(data);
  expect(renderWebSearchCallOutput(data)).toContain('not configured');
});
