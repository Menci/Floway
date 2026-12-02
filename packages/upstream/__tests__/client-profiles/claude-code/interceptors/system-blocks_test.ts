import { describe, expect, test } from 'vitest';

import {
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  isLeanPromptModel,
  LEAN_TEMPLATE_BLOCK,
  pickDefaultTemplateBlock,
} from '../../../../src/client-profiles/claude-code/interceptors/system-blocks.ts';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

const minimalBody = (firstUserText: string): AnthropicMessagesPayload => ({
  model: 'claude-sonnet-4-5-20250929',
  max_tokens: 1024,
  messages: [{ role: 'user', content: firstUserText }],
});

describe('computeCcVersionFingerprint', () => {
  test('matches the known vector for a long first-user text', () => {
    const body = minimalBody('hello world this is a test prompt');
    // 'hello world this is a test prompt' — bytes[4]='o' (0x6F),
    // bytes[7]='o' (0x6F, second 'o' in "world"), bytes[20]='a' (0x61).
    expect(computeCcVersionFingerprint('2.1.280', body)).toBe('309');
  });

});

describe('pickDefaultTemplateBlock — Classic vs Lean layout', () => {
  test.each([
    'claude-3-5-sonnet-20241022',
    'claude-haiku-4-5-20251001',
    'claude-sonnet-4-0',
    'claude-sonnet-4-5-20250929',
    'claude-sonnet-4-6',
    'claude-sonnet-5',
    'claude-sonnet-5-20260101',
    'claude-opus-4-5',
    'claude-opus-4-6',
    'claude-opus-4-7',
    'deepseek-chat',
    'my-custom-model',
  ])('selects Classic template for %s', modelId => {
    expect(isLeanPromptModel(modelId)).toBe(false);
    expect(pickDefaultTemplateBlock(modelId)).toBe(DEFAULT_TEMPLATE_BLOCK);
  });

  test.each([
    'claude-opus-5',
    'claude-opus-5-5',
    'claude-opus-5-5-20260601',
    'claude-opus-5-5[1m]',
    'us.anthropic.claude-opus-5-5:0',
    'claude-fable-5',
    'claude-fable-5-1',
    'claude-fable-5-2',
    'claude-mythos-5',
    'claude-mythos-5-2',
    'claude-haiku-5-5',
    'claude-sonnet-5-5',
    'claude-opus-5-eap',
  ])('selects Lean template for %s', modelId => {
    expect(isLeanPromptModel(modelId)).toBe(true);
    expect(pickDefaultTemplateBlock(modelId)).toBe(LEAN_TEMPLATE_BLOCK);
  });
});
