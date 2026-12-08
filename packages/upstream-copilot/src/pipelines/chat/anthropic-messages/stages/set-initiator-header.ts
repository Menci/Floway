import { copilotOpSpaces, type CopilotOpRequest } from '../../../dispatch.ts';
import { required, setHeader, type Step } from '@floway-dev/pipeline';
import { UPSTREAM_OP_SLUG, type UpstreamResponse, type UpstreamServices } from '@floway-dev/upstream';

type AnthropicMessagesOp = 'anthropicMessages' | 'anthropicMessagesCountTokens';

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
export const createSetInitiatorHeaderStage = <Op extends AnthropicMessagesOp>(
  op: Op,
): Step<CopilotOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices> => {
  const space = copilotOpSpaces[op];
  return space.stage.step({
    name: `copilot:${UPSTREAM_OP_SLUG[op]}:set-initiator-header`,
    request: {
      needs: { payload: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
    execute: async (req, scope) => {
      const lastMessage = req.payload.body.messages.at(-1);
      let initiator: 'user' | 'agent';
      if (lastMessage?.role !== 'user') {
        initiator = 'agent';
      } else if (!Array.isArray(lastMessage.content)) {
        initiator = 'user';
      } else {
        initiator = lastMessage.content.some(block => block.type !== 'tool_result') ? 'user' : 'agent';
      }

      return await scope.next({
        ...req,
        'copilot.headers': setHeader(req['copilot.headers'], 'x-initiator', initiator),
      });
    },
  });
};
