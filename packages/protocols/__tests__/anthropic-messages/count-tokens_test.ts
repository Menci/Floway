import { expect, test } from 'vitest';

import { decodeAnthropicMessagesCountTokensResult } from '../../src/anthropic-messages/count-tokens.ts';
import { parseJSONWithRawNumbers } from '../../src/common/json.ts';

test('decodeAnthropicMessagesCountTokensResult accepts non-negative integers including rawJSON tokens', () => {
  const decoded = decodeAnthropicMessagesCountTokensResult(parseJSONWithRawNumbers('{"input_tokens":42.0,"extra":"kept"}'));
  expect(decoded).toEqual({ ok: true, value: { input_tokens: 42, extra: 'kept' } });
});

test('decodeAnthropicMessagesCountTokensResult rejects missing, negative, or fractional input_tokens', () => {
  expect(decodeAnthropicMessagesCountTokensResult({ input_tokens: -1 }).ok).toBe(false);
  expect(decodeAnthropicMessagesCountTokensResult({ input_tokens: 1.5 }).ok).toBe(false);
  expect(decodeAnthropicMessagesCountTokensResult({}).ok).toBe(false);
  expect(decodeAnthropicMessagesCountTokensResult(null).ok).toBe(false);
});
