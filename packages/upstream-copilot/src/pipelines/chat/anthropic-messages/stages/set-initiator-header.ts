import { copilotBaseFacts } from '../../../dispatch.ts';
import { required, setHeader } from '@floway-dev/pipeline';
import type { AnthropicMessagesUpstreamPayload } from '@floway-dev/upstream';

const space = copilotBaseFacts.extend<{ payload: AnthropicMessagesUpstreamPayload }>();

/**
 * Copilot's `x-initiator` header distinguishes turns that the human user just
 * triggered (`user`) from turns the agent triggered to consume a tool result
 * (`agent`). The header gates Copilot-side abuse controls and conversation
 * accounting. We classify by the last message: a user turn whose content
 * mixes plain blocks with tool_results is still user-initiated; a user turn
 * whose content is *only* tool_results is the agent consuming results, and
 * any assistant-final turn (which only happens on count-tokens replays) is
 * always agent.
 *
 * The header name is lowercase `x-initiator`; HTTP header names are
 * case-insensitive on the wire, so the casing is cosmetic.
 *
 * Shared by both the streaming Anthropic Messages pipeline and count_tokens.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/master/src/services/copilot/create-chat-completions.ts
 */
export const setInitiatorHeaderStage = space.defineStage({
  name: 'copilot:anthropic-messages:set-initiator-header',
  through: {
    request: {
      needs: { payload: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    const lastMessage = facts.payload.body.messages.at(-1);
    let initiator: 'user' | 'agent';
    if (lastMessage?.role !== 'user') {
      initiator = 'agent';
    } else if (!Array.isArray(lastMessage.content)) {
      initiator = 'user';
    } else {
      initiator = lastMessage.content.some(block => block.type !== 'tool_result') ? 'user' : 'agent';
    }

    return await scope.next({
      ...facts,
      'copilot.headers': setHeader(facts['copilot.headers'], 'x-initiator', initiator),
    });
  },
});
