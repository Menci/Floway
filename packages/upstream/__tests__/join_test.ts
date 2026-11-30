import { test } from 'vitest';

import { joinBaseAndPath, validateUpstreamPath } from '../src/join.ts';
import { assertEquals, assertFalse } from '@floway-dev/test-utils';

test('validateUpstreamPath rejects relative segments', () => {
  assertFalse(validateUpstreamPath('/api/../chat', 'chat').ok);
});

test('joinBaseAndPath preserves a base subpath', () => {
  assertEquals(joinBaseAndPath('https://host.example/api', '/v1/messages'), 'https://host.example/api/v1/messages');
  assertEquals(joinBaseAndPath('https://host.example/api/', '/v1/messages'), 'https://host.example/api/v1/messages');
  assertEquals(joinBaseAndPath('https://host.example', '/v1/messages'), 'https://host.example/v1/messages');
});

test('joinBaseAndPath preserves baseUrl query parameters and merges path query parameters without double slashes', () => {
  assertEquals(
    joinBaseAndPath('https://proxy.example/api?api-version=2024-06-01', '/v1/messages'),
    'https://proxy.example/api/v1/messages?api-version=2024-06-01',
  );
  assertEquals(
    joinBaseAndPath('https://proxy.example/api/?api-version=2024-06-01', '/v1beta/models/gemini-2.5:streamGenerateContent?alt=sse'),
    'https://proxy.example/api/v1beta/models/gemini-2.5:streamGenerateContent?api-version=2024-06-01&alt=sse',
  );
});
