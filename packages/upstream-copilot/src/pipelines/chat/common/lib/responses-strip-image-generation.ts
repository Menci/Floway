import { mapChanged } from '../../../common/lib/map-changed.ts';
import type { CanonicalOpenAIResponsesInputItem, OpenAIResponsesTool } from '@floway-dev/protocols/openai-responses';

// Copilot filters public image generation out of Responses tool declarations
// and selectors. Other tool carriers and their relative order stay intact.
// https://github.com/caozhiyuan/copilot-api/blob/5d37d5b1ac6566c935a5c26d046396ee5fa423cc/src/routes/responses/handler.ts#L187-L204
export const omitImageGeneration = (tools: OpenAIResponsesTool[]): OpenAIResponsesTool[] => {
  const remaining = tools.filter(tool => tool.type !== 'image_generation');
  return remaining.length === tools.length ? tools : remaining;
};

export const stripInputImageGeneration = (
  input: CanonicalOpenAIResponsesInputItem[],
): CanonicalOpenAIResponsesInputItem[] =>
  mapChanged(input, item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const remaining = omitImageGeneration(item.tools);
    return remaining === item.tools ? item : { ...item, tools: remaining };
  });

export const hasInputTools = (input: readonly CanonicalOpenAIResponsesInputItem[]): boolean =>
  input.some(item => (item.type === 'additional_tools' || item.type === 'tool_search_output') && item.tools.length > 0);
