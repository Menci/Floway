import { copilotOpSpaces, type CopilotOpRequest } from '../../../dispatch.ts';
import { required, setHeader, type Step } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';
import { UPSTREAM_OP_SLUG, type UpstreamResponse, type UpstreamServices } from '@floway-dev/upstream';

type ResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

/**
 * Copilot's `x-initiator` header distinguishes user-triggered turns from
 * agent-triggered tool-result consumption. On OpenAI Responses the discriminator is
 * the last input item — but the set of "agent" shapes is broader than just
 * `function_call_output`:
 *
 * - Tool-output-style items lack a `role` field entirely
 *   (`function_call_output`, `custom_tool_call_output`, `tool_search_output`,
 *   plus any future hosted-tool output shape). Classify them as agent.
 * - An assistant message replayed back into `input` is also agent-driven.
 *
 * Role-bearing user / system / developer items — including the canonical
 * `additional_tools` developer item — and an empty input mean initiator = user.
 *
 * The header name is lowercase `x-initiator`; HTTP header names are
 * case-insensitive on the wire, so the casing is cosmetic.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L75-L87
 *   (`hasAgentInitiator`)
 */
export const createSetInitiatorHeaderStage = <Op extends ResponsesOp>(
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
      const lastItem: CanonicalOpenAIResponsesInputItem | undefined = req.payload.input.at(-1);
      const role = lastItem === undefined ? undefined : (lastItem as { role?: unknown }).role;
      const initiator: 'user' | 'agent' = lastItem !== undefined
        && (role === undefined || role === null || role === '' || role === 'assistant')
        ? 'agent'
        : 'user';

      return await scope.next({
        ...req,
        'copilot.headers': setHeader(req['copilot.headers'], 'x-initiator', initiator),
      });
    },
  });
};
