import { expect, test } from 'vitest';

import { joinBaseAndPath, validateUpstreamPath } from '../src/url.ts';

test('validateUpstreamPath rejects relative segments', () => {
  expect(validateUpstreamPath('/api/../chat', 'chat').ok).toBe(false);
});

test('joinBaseAndPath preserves a base subpath', () => {
  expect(joinBaseAndPath('https://host.example/api', '/v1/messages')).toBe('https://host.example/api/v1/messages');
});
