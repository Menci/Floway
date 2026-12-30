import { expect, test } from 'vitest';

import {
  isOpenAISearchOperation,
  parseOpenAISearchCommands,
} from '../../../../../src/pipelines/common/lib/openai-search/commands.ts';
import { renderAlphaSearchOutputForTesting } from '../../../../../src/pipelines/search/alpha-search/stages/execute-local-search.ts';

test('keeps diagnostics out of execution without shifting subsequent IDs or reordering Alpha output', () => {
  const { commands } = parseOpenAISearchCommands({
    search_query: [{}, { q: 'valid', domains: ['site.test'], recency: 3 }],
    open: [{ ref_id: 'turn1' }],
    find: [{ ref_id: 'https://site.test' }],
  });
  expect(commands.filter(isOpenAISearchOperation)).toEqual([{ kind: 'search', id: 1, query: 'valid', domains: ['site.test'], recencyDays: 3 }]);
  const output = renderAlphaSearchOutputForTesting(commands, {
    outcomes: [{ operationId: 1, status: 'ok', value: { kind: 'search', hits: [] } }],
  });
  expect(output).toMatch(/"q".*valid.*turn1.*pattern/s);
});
