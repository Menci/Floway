import { copilotBaseFacts } from '../../../dispatch.ts';
import { required, setHeader } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

/**
 * Copilot's OpenAI Responses endpoint requires the private
 * `copilot-vision-request: true` header to accept image inputs. Canonical
 * OpenAI Responses carries `input_image` blocks in message content and in multimodal
 * function/custom tool output arrays, so all three containers participate in
 * the same detection rule.
 *
 * References:
 * - https://github.com/caozhiyuan/copilot-api/blob/cd0d0182eb4b9bf68a3376dc79728afa7f42ce07/src/lib/api-config.ts#L248-L258
 * - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L176-L201
 */
const itemHasImage = (item: CanonicalOpenAIResponsesInputItem): boolean => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  return Array.isArray(content) && content.some(part => part.type === 'input_image');
};

const space = copilotBaseFacts.extend<{ payload: { readonly input: readonly CanonicalOpenAIResponsesInputItem[] } }>();

export const setVisionHeaderStage = space.defineStage({
  name: 'copilot:openai-responses:set-vision-header',
  through: {
    request: {
      needs: { payload: required, 'copilot.headers': required },
      provides: { 'copilot.headers': required },
    },
  },
  execute: async (facts, scope) => {
    if (!facts.payload.input.some(itemHasImage)) return await scope.next(facts);

    return await scope.next({
      ...facts,
      'copilot.headers': setHeader(facts['copilot.headers'], 'copilot-vision-request', 'true'),
    });
  },
});
