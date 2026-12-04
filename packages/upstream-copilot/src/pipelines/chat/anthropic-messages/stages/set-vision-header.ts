import { copilotBaseFacts } from '../../../dispatch.ts';
import { required, setHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesAssistantMessage, AnthropicMessagesUserMessage } from '@floway-dev/protocols/anthropic-messages';
import type { AnthropicMessagesUpstreamPayload } from '@floway-dev/upstream';

/**
 * Copilot rejects Anthropic `image` blocks as plain text unless the private
 * `copilot-vision-request: true` header is set. Detection must scan the final
 * post-mutation payload and cover both the top-level `message.content` and
 * the nested `tool_result.content[]` shape; Anthropic allows images in both
 * positions.
 *
 * Shared by both the streaming Anthropic Messages pipeline and count_tokens.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/commit/1f6b98924ae092db9b2010846c32e5cbf10817df
 */
const contentHasImage = (content: AnthropicMessagesUserMessage['content'] | AnthropicMessagesAssistantMessage['content']): boolean => {
  if (!Array.isArray(content)) return false;
  return content.some(block => {
    if (block.type === 'image') return true;
    if (block.type === 'tool_result' && Array.isArray(block.content)) {
      return block.content.some(inner => inner.type === 'image');
    }
    return false;
  });
};

const space = copilotBaseFacts.extend<{ payload: AnthropicMessagesUpstreamPayload }>();

export const setVisionHeaderStage = space.defineStage({
  name: 'copilot:anthropic-messages:set-vision-header',
  through: {
    request: {
      needs: { payload: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    if (!facts.payload.body.messages.some(message => contentHasImage(message.content))) {
      return await scope.next(facts);
    }

    return await scope.next({
      ...facts,
      'copilot.headers': setHeader(facts['copilot.headers'], 'copilot-vision-request', 'true'),
    });
  },
});
