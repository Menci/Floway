import { test } from 'vitest';

import { geminiGenerateContentErrorFromIR } from '../../../../src/protocols/gemini-generate-content/as-source/error.ts';
import { assertEquals } from '@floway-dev/test-utils';

test.each([503])('keeps upstream HTTP %i with its native RPC status', status => {
  const error = geminiGenerateContentErrorFromIR({ message: 'upstream unavailable' }, status);
  assertEquals(error.code, status);
  assertEquals(error.status, 'UNAVAILABLE');
  assertEquals(error.message, 'upstream unavailable');
});

test('keeps a status the inferred table would have flattened', () => {
  const error = geminiGenerateContentErrorFromIR({ message: 'payment required' }, 402);

  assertEquals(error.code, 402);
  assertEquals(error.status, 'UNKNOWN');
});

test('derives RPC status and HTTP code from IR code/type when streaming has no HTTP status', () => {
  const policy = geminiGenerateContentErrorFromIR({
    message: 'blocked by safety',
    type: 'invalid_request_error',
    code: 'content_policy_violation',
  });
  assertEquals(policy.code, 400);
  assertEquals(policy.status, 'INVALID_ARGUMENT');

  const rateLimited = geminiGenerateContentErrorFromIR({
    message: 'too many requests',
    code: 'rate_limit_exceeded',
  });
  assertEquals(rateLimited.code, 429);
  assertEquals(rateLimited.status, 'RESOURCE_EXHAUSTED');

  const overloaded = geminiGenerateContentErrorFromIR({
    message: 'try again later',
    type: 'overloaded_error',
  });
  assertEquals(overloaded.code, 503);
  assertEquals(overloaded.status, 'UNAVAILABLE');
});
