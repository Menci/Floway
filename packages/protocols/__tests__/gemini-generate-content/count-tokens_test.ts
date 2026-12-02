import { expect, test } from 'vitest';

import { parseJSONWithRawNumbers } from '../../src/common/json.ts';
import { decodeGeminiGenerateContentCountTokensResult } from '../../src/gemini-generate-content/count-tokens.ts';

test('decodeGeminiGenerateContentCountTokensResult accepts non-negative integers including rawJSON tokens', () => {
  const decoded = decodeGeminiGenerateContentCountTokensResult(parseJSONWithRawNumbers('{"totalTokens":17.0,"cachedContentTokenCount":4}'));
  expect(decoded).toEqual({ ok: true, value: { totalTokens: 17, cachedContentTokenCount: 4 } });
});

test('decodeGeminiGenerateContentCountTokensResult rejects invalid totalTokens payloads', () => {
  expect(decodeGeminiGenerateContentCountTokensResult({ totalTokens: -1 }).ok).toBe(false);
  expect(decodeGeminiGenerateContentCountTokensResult({ totalTokens: 2.5 }).ok).toBe(false);
  expect(decodeGeminiGenerateContentCountTokensResult({}).ok).toBe(false);
  expect(decodeGeminiGenerateContentCountTokensResult('bad').ok).toBe(false);
});
