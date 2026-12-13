import type { TextValue } from '@floway-dev/protocols/common';
import {
  collectOpenAIResponsesTools,
  WEB_SEARCH_HOSTED_TYPE_NAMES,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesImageGenerationTool,
  type OpenAIResponsesTool,
  type OpenAIResponsesWebSearchTool,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_tool.py
// https://github.com/openai/openai-python/blob/e75766769547601a25ed83b666c4d0fd046881f0/src/openai/types/responses/web_search_preview_tool.py
export const WEB_SEARCH_HOSTED_TYPES: ReadonlySet<string> = new Set<string>(WEB_SEARCH_HOSTED_TYPE_NAMES);

export const isHostedWebSearchTool = (
  tool: OpenAIResponsesTool<TextValue>,
): tool is OpenAIResponsesWebSearchTool =>
  typeof tool.type === 'string' && WEB_SEARCH_HOSTED_TYPES.has(tool.type);

export const isHostedImageGenerationTool = <TText extends TextValue>(
  tool: OpenAIResponsesTool<TText>,
): tool is OpenAIResponsesImageGenerationTool<TText> =>
  tool.type === 'image_generation';

export const webSearchHostedToolEnabled = (
  targetApi: string,
  options: UpstreamOptionValues,
): boolean => targetApi !== 'openaiResponses' || options.openaiResponsesWebSearch === 'shim';

export const imageGenerationHostedToolEnabled = (
  targetApi: string,
  options: UpstreamOptionValues,
): boolean => targetApi !== 'openaiResponses' || options.openaiResponsesImageGeneration === 'shim';

export const hasWebSearchHostedToolActivity = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  tools: readonly OpenAIResponsesTool<TextValue>[],
): boolean =>
  tools.some(isHostedWebSearchTool) || payload.input.some(item => item.type === 'web_search_call');

export const hasImageGenerationReplayInput = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
): boolean => payload.input.some(item => item.type === 'image_generation_call');

export const hostedToolShimWillActivate = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  options: UpstreamOptionValues,
): boolean => {
  const webSearchEnabled = webSearchHostedToolEnabled('openaiResponses', options);
  const imageGenerationEnabled = imageGenerationHostedToolEnabled('openaiResponses', options);
  if (!webSearchEnabled && !imageGenerationEnabled) return false;

  const tools = collectOpenAIResponsesTools(payload);
  return (webSearchEnabled && hasWebSearchHostedToolActivity(payload, tools))
    || (imageGenerationEnabled && (tools.some(isHostedImageGenerationTool) || hasImageGenerationReplayInput(payload)));
};
