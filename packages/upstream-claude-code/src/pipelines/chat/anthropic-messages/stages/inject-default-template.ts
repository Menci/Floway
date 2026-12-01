import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { DEFAULT_TEMPLATE_BLOCK } from '../lib/system-blocks.ts';
import { required, transform } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';

// Anthropic counts cache breakpoints across the system, tools and messages.
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const ANTHROPIC_CACHE_BREAKPOINT_CAP = 4;

const countCacheBreakpoints = (payload: AnthropicMessagesPayload): number => {
  let count = 0;
  if (payload.tools) {
    for (const tool of payload.tools) {
      if ('cache_control' in tool && tool.cache_control) count++;
    }
  }
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (block.cache_control) count++;
    }
  }
  for (const message of payload.messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if ('cache_control' in block && block.cache_control) count++;
    }
  }
  return count;
};

export const injectDefaultTemplate = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.inject-default-template',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'claudeCode.shaped': required<boolean>(),
      },
      provides: { payload: required<AnthropicMessagesPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: transform(() => ({
    request: facts => {
      if (facts['claudeCode.shaped']) return facts;
      const { payload } = facts;
      if (!Array.isArray(payload.system)) throw new TypeError('Claude Code template requires a system block array');
      // Keep the CLI template text when callers already used every breakpoint.
      const block = countCacheBreakpoints(payload) >= ANTHROPIC_CACHE_BREAKPOINT_CAP
        ? { type: 'text' as const, text: DEFAULT_TEMPLATE_BLOCK.text }
        : DEFAULT_TEMPLATE_BLOCK;
      return { ...facts, payload: { ...payload, system: [...payload.system, block] } };
    },
  })),
});
