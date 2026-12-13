import { setHeader, type HttpHeaders } from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesInputItem } from '@floway-dev/protocols/openai-responses';

const itemHasImage = (item: CanonicalOpenAIResponsesInputItem<TextValue>): boolean => {
  const content = item.type === 'message'
    ? item.content
    : item.type === 'function_call_output' || item.type === 'custom_tool_call_output' ? item.output : undefined;
  return Array.isArray(content) && content.some(part => part.type === 'input_image');
};

// References:
// - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L75-L87
// - https://github.com/caozhiyuan/copilot-api/blob/cd8207cb70ede07771bf37a04accfbf2af76d980/src/routes/responses/utils.ts#L176-L201
export const deriveOpenAIResponsesWireHeaders = (
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): HttpHeaders => {
  const lastItem = input.at(-1);
  const role = lastItem === undefined ? undefined : (lastItem as { role?: unknown }).role;
  const initiator: 'user' | 'agent' = lastItem !== undefined
    && (role === undefined || role === null || role === '' || role === 'assistant')
    ? 'agent'
    : 'user';

  let headers: HttpHeaders = [['x-initiator', initiator]];
  if (input.some(itemHasImage)) {
    headers = setHeader(headers, 'copilot-vision-request', 'true');
  }
  return headers;
};
