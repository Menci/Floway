import { expect, test } from 'vitest';

import {
  projectResponsesSearchForTesting,
  renderWebSearchCallOutputForTesting,
  responsesSearchRequestOptionsForTesting,
} from '../../../../../../src/pipelines/chat/openai-responses/stages/run-hosted-tools/web-search.ts';
import {
  parseOpenAISearchCommands,
  type OpenAISearchOperation,
} from '../../../../../../src/pipelines/common/lib/openai-search/commands.ts';
import type { SearchResultIR } from '@floway-dev/gateway-web-search';

const commandsFor = (commands: Record<string, unknown>) => parseOpenAISearchCommands(commands).commands;

test('projects invalid open and find commands to Responses diagnostic actions', () => {
  const commands = commandsFor({
    open: [{ ref_id: 'turn1' }],
    find: [{ ref_id: 'https://site.test' }],
  });
  expect(projectResponsesSearchForTesting([commands[0]!], { outcomes: [] }, true).action).toMatchObject({ type: 'search', query: 'turn1' });
  expect(projectResponsesSearchForTesting([commands[1]!], { outcomes: [] }, true).action).toEqual({
    type: 'find_in_page', url: 'https://site.test', pattern: '',
  });
});

test('ignores external_web_access only on Responses preview tools', () => {
  expect(responsesSearchRequestOptionsForTesting({ type: 'web_search', external_web_access: false }, undefined).filters.indexOnly).toBe(true);
  expect(responsesSearchRequestOptionsForTesting({ type: 'web_search_preview', external_web_access: false }, undefined).filters.indexOnly).toBeUndefined();
});

test('renders query failures only at the protocol boundary, and clips results without splitting surrogate pairs', () => {
  const commands = commandsFor({ search_query: [{ q: 'one' }, { q: 'two' }] });
  const prefix = 'x'.repeat(2047);
  const hit = { url: 'https://example.com', title: 'Example', content: [{ type: 'text' as const, text: `${prefix}🍏end` }] };
  const result: SearchResultIR<OpenAISearchOperation> = {
    outcomes: [
      { status: 'ok', operationId: 0, value: { kind: 'search', hits: [hit] } },
      { status: 'failed', operationId: 1, scope: 'operation', error: { code: 'unavailable' } },
    ],
  };
  const data = projectResponsesSearchForTesting(commands, result, true);
  expect(data.action).toMatchObject({ sources: [{ type: 'url', url: hit.url }] });
  expect(data.results).toMatchObject([
    { url: hit.url, snippet: `${prefix}…` },
    { url: '', snippet: expect.stringContaining('unavailable') },
  ]);
  expect(renderWebSearchCallOutputForTesting({ ...data, outputText: '' })).toBe('');
});

test('reports empty sources for skipped queries and omits sources on configuration failure regardless of order', () => {
  const commands = commandsFor({ search_query: [{ q: 'a' }, { q: 'b' }] });
  const skipped = commands.map((_, operationId) => ({ status: 'skipped', operationId } as const));
  expect(projectResponsesSearchForTesting(commands, { outcomes: skipped }, true).action).toHaveProperty('sources', []);
  const unavailable = commands.map((_, operationId) => ({
    status: 'failed', scope: 'configuration', error: { code: 'unavailable', message: 'not configured' }, operationId,
  } as const));
  const data = projectResponsesSearchForTesting(commands, { outcomes: unavailable }, true);
  expect(data.action).not.toHaveProperty('sources');
  expect(data.results).toHaveLength(1);
  expect(projectResponsesSearchForTesting(commands, { outcomes: [skipped[0]!, unavailable[1]!] }, true)).toEqual(data);
  expect(projectResponsesSearchForTesting(commands, { outcomes: [unavailable[0]!, skipped[1]!] }, true)).toEqual(data);
  expect(renderWebSearchCallOutputForTesting(data)).toContain('not configured');
  const mixed = commandsFor({ search_query: [{ q: 'one' }, { q: 'two' }], image_query: [{ q: 'photo' }] });
  const failure = projectResponsesSearchForTesting(mixed, { outcomes: [...unavailable, { status: 'skipped', operationId: 2 }] }, true);
  expect(renderWebSearchCallOutputForTesting(failure)).toMatch(/one \| two.*not configured.*photo/s);
  expect(failure.action).not.toHaveProperty('sources');
});
