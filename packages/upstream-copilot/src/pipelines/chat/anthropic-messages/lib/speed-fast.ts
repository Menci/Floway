import type {
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';

/**
 * Anthropic Fast Mode is carried by `speed: 'fast'` on the request and echoed
 * as `usage.speed: 'fast'` on `message_start`. Copilot selects the lane via
 * the `-fast` raw model id and never echoes `usage.speed`, so we strip known
 * values (`'fast' | 'standard'`) outbound and stamp `usage.speed: 'fast'` on
 * inbound `message_start` events when Fast Mode was requested. Unknown `speed`
 * values pass through untouched so upstream rejects them accurately.
 *
 * References:
 * - https://docs.claude.com/en/build-with-claude/fast-mode
 * - https://docs.claude.com/en/api/service-tiers
 */
export const stripAnthropicSpeed = (
  body: AnthropicMessagesPayload,
): { readonly body: AnthropicMessagesPayload; readonly stampFast: boolean } => {
  const speed = body.speed;
  const stampFast = speed === 'fast';
  if (speed === 'fast' || speed === 'standard') {
    const { speed: _stripped, ...rest } = body;
    return { body: rest, stampFast };
  }
  return { body, stampFast };
};

export const stampFastSpeedOnEvent = (
  event: AnthropicMessagesStreamEventEx,
): AnthropicMessagesStreamEventEx => {
  if (event.type !== 'message_start') return event;
  return {
    ...event,
    message: {
      ...event.message,
      usage: { ...event.message.usage, speed: 'fast' },
    },
  };
};
