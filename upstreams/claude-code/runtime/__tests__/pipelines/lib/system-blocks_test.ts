import { describe, expect, test } from 'vitest';

import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { computeCcVersionFingerprint, DEFAULT_TEMPLATE_BLOCK, isLeanPromptModel, LEAN_TEMPLATE_BLOCK, pickDefaultTemplateBlock } from '@floway-dev/upstream/client-profiles';

const minimalBody = (firstUserText: string): AnthropicMessagesPayload => ({
  max_tokens: 1024,
  messages: [{ role: 'user', content: firstUserText }],
});

test('selects Classic and Lean prompt layouts from upstream model IDs', () => {
  for (const id of ['claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-20260101', 'claude-opus-4-7', 'custom-model']) {
    expect(isLeanPromptModel(id)).toBe(false);
    expect(pickDefaultTemplateBlock(id)).toBe(DEFAULT_TEMPLATE_BLOCK);
  }
  for (const id of ['claude-opus-5', 'claude-opus-5-5[1m]', 'us.anthropic.claude-opus-5-5:0', 'claude-fable-5-1', 'claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-eap']) {
    expect(isLeanPromptModel(id)).toBe(true);
    expect(pickDefaultTemplateBlock(id)).toBe(LEAN_TEMPLATE_BLOCK);
  }
});

describe('computeCcVersionFingerprint', () => {
  test('matches the known vector for a long first-user text', () => {
    const body = minimalBody('hello world this is a test prompt');
    // 'hello world this is a test prompt' — bytes[4]='o' (0x6F),
    // bytes[7]='o' (0x6F, second 'o' in "world"), bytes[20]='a' (0x61).
    expect(computeCcVersionFingerprint('2.1.280', body)).toBe('309');
  });
});
