import { expect, test } from 'vitest';

import {
  isLocalOperation,
  parseWebSearchOperations,
  type LocalOperation,
} from '../../../../src/pipelines/search/openai/commands.ts';
import {
  projectResponsesSearch,
  renderAlphaSearchOutput,
  renderWebSearchCallOutput,
} from '../../../../src/pipelines/search/openai/render.ts';
import { localHostedSearchSettings, localSearchSettings, searchOptionsForCall } from '../../../../src/pipelines/search/openai/settings.ts';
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
  expect(output).toBe([
    'Search results for "":\n\n[1] Missing argument\n\nError: missing required argument "q".',
    'Search results for "valid":\n\n(no results)',
    'Search results for "turn1":\n\n[1] Invalid ref_id\n\nError: ref_id must be a fully-qualified URL in the gateway shim (got \'turn1\'). The gateway shim does not preserve prior-call ids across turns.',
    'Error: missing required argument "pattern".',
  ].join('\n\n'));
  expect(projectResponsesSearch([commands[2]!], { outcomes: [] }, true).action).toMatchObject({ type: 'search', query: 'turn1' });
  expect(projectResponsesSearch([commands[3]!], { outcomes: [] }, true).action).toEqual({
    type: 'find_in_page', url: 'https://site.test', pattern: '',
  });
});

test('retains access, location and per-call limits without letting unimplemented commands through the local gate', () => {
  const settings = localSearchSettings({
    search_context_size: 'high',
    user_location: { country: 'JP', city: 'Tokyo' },
    filters: { blocked_domains: ['example.com'] },
    external_web_access: false,
  });
  expect(settings).toEqual({
    filters: { access: 'cached', userLocation: { country: 'JP', city: 'Tokyo' }, blockedDomains: ['example.com'] },
    maxResults: 40,
  });
  expect(searchOptionsForCall(settings, undefined).limits?.maxResults).toBe(40);
  expect(localHostedSearchSettings({ type: 'web_search_preview', external_web_access: false }).filters.access).toBeUndefined();
  expect(localHostedSearchSettings({ type: 'web_search', external_web_access: false }).filters.access).toBe('cached');
  expect(parseWebSearchOperations({ open: [{ ref_id: 'https://site.test', lineno: 2 }] }).unsupported).toContain('commands.open[0].lineno');
  expect(parseWebSearchOperations({ image_query: [{ q: 'x' }] }).unsupported).toContain('commands.image_query');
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
  expect(data).toEqual({
    action: { type: 'search', query: 'one | two', queries: ['one', 'two'], sources: [{ type: 'url', url: hit.url }] },
    results: [
      { type: 'text_result', url: hit.url, title: hit.title, snippet: `${prefix}…` },
      { type: 'text_result', url: '', title: 'Search error', snippet: 'Search failed: unavailable' },
    ],
  });
  expect(hit.content[0]?.text).toBe(raw);
  expect(renderWebSearchCallOutput(data)).toContain('Search failed: unavailable');
  expect(renderWebSearchCallOutput({ ...data, outputText: '' })).toBe('');
});

test('preserves the single vs multi-query sources contract and collapses configuration diagnostics once', () => {
  const commands = commandsFor({ search_query: [{ q: 'a' }, { q: 'b' }] });
  const skipped = commands.map((_, operationId) => ({ status: 'skipped', reason: 'empty-domain-intersection', operationId } as const));
  const single = projectResponsesSearch(commands.slice(0, 1), { outcomes: skipped.slice(0, 1) }, true);
  expect(single.action).not.toHaveProperty('sources');
  expect(projectResponsesSearch(commands, { outcomes: skipped }, true).action).toHaveProperty('sources', []);
  const unavailable = commands.map((_, operationId) => ({
    status: 'failed', scope: 'configuration', error: { code: 'unavailable', message: 'not configured' }, operationId,
  } as const));
  const data = projectResponsesSearch(commands, { outcomes: unavailable }, true);
  expect(data.action).not.toHaveProperty('sources');
  expect(data.results).toHaveLength(1);
  const mixed = projectResponsesSearch(commands, { outcomes: [skipped[0]!, unavailable[1]!] }, true);
  expect(mixed).toEqual(data);
  expect(renderWebSearchCallOutput(data)).toContain('Search failed: not configured');
});

test('preserves requested URLs and find actions when page retrieval fails', () => {
  const url = 'https://site.test/doc';
  const commands = commandsFor({ find: [{ ref_id: url, pattern: 'x' }] });
  const data = projectResponsesSearch(commands, {
    outcomes: [{ operationId: 0, status: 'failed', scope: 'batch', error: { code: 'unavailable', message: 'timeout' } }],
  }, true);
  expect(data.action).toEqual({ type: 'find_in_page', url, pattern: 'x' });
  expect(renderWebSearchCallOutput(data)).toBe('Error fetching URL `https://site.test/doc`: timeout');
});
