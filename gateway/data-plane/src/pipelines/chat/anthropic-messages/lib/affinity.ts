import { createPartAffinity } from '../../common/index.ts';
import type { TextValue } from '@floway-dev/json-shared';
import type {
  AnthropicMessagesAssistantInputContentBlock,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
} from '@floway-dev/protocols/anthropic-messages';

export const {
  unwrap: unwrapAnthropicMessagesAffinity,
  project: projectAnthropicMessagesAffinityIngress,
} = createPartAffinity<
  AnthropicMessagesPayload<TextValue>,
  AnthropicMessagesMessage<TextValue>,
  AnthropicMessagesAssistantInputContentBlock<TextValue>
>({
  turns: payload => payload.messages,
  withTurns: (payload, messages) => ({ ...payload, messages }),
  parts: message => message.role === 'assistant' && Array.isArray(message.content) ? message.content : undefined,
  withParts: (message, content) => ({ ...message, content }),
  carrier: block => {
    if (block.type === 'redacted_thinking') {
      return { slot: 'data', domain: 'anthropic-messages.redacted_thinking.data', value: block.data };
    }
    if (block.type === 'thinking') {
      return {
        slot: 'signature',
        domain: 'anthropic-messages.thinking.signature',
        value: typeof block.signature === 'string' && block.signature !== '' ? block.signature : undefined,
      };
    }
  },
  // Thinking can only be replayed with its original upstream signature.
  // https://docs.anthropic.com/en/docs/build-with-claude/extended-thinking#preserving-thinking-blocks
  reasoning: block => block.type === 'thinking',
  remove: block => {
    if (block.type !== 'thinking') return;
    const { signature: _signature, ...unsigned } = block;
    return unsigned as typeof block;
  },
});
