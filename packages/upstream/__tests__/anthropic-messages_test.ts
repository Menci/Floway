import { expect, test } from 'vitest';

import { headersForAnthropicMessagesCall } from '../src/anthropic-messages.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { secret } from '@floway-dev/pipeline';

test('headersForAnthropicMessagesCall replaces an ordinary collision with ordered typed beta tokens and preserves Secret headers', () => {
  const apiKey = secret('sk-ant-secret');
  const ordinary: HttpHeaders = [
    ['anthropic-beta', 'ordinary-must-not-win'],
    ['x-request-id', 'request-1'],
    ['x-api-key', apiKey],
  ];
  const headers = headersForAnthropicMessagesCall(ordinary, ['context-1m', 'advanced-tool-use']);

  expect(headers).toEqual([
    ['x-request-id', 'request-1'],
    ['x-api-key', apiKey],
    ['anthropic-beta', 'context-1m,advanced-tool-use'],
  ]);
  expect(ordinary[0]?.[1]).toBe('ordinary-must-not-win');
});

test('headersForAnthropicMessagesCall removes an ordinary collision when the typed token list is empty', () => {
  expect(headersForAnthropicMessagesCall([['anthropic-beta', 'ordinary-must-not-survive'], ['x-request-id', 'request-1']], [])).toEqual([
    ['x-request-id', 'request-1'],
  ]);
});
