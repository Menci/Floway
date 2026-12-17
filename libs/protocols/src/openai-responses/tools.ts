import type { CanonicalOpenAIResponsesPayload, OpenAIResponsesTool } from './index.ts';
import type { TextValue } from '@floway-dev/json-shared';

// `web_search` ships under four equivalent type values (current + dated
// + preview + dated-preview). All four name the same hosted tool. The
// canonical list lives here so the runtime Set and this TS union can't
// drift.
// https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/responses/responses.ts
export const WEB_SEARCH_HOSTED_TYPE_NAMES = [
  'web_search',
  'web_search_2025_08_26',
  'web_search_preview',
  'web_search_preview_2025_03_11',
] as const;

export const collectOpenAIResponsesToolEntries = <TText extends TextValue = string>(
  payload: {
    readonly tools?: CanonicalOpenAIResponsesPayload<TText>['tools'];
    readonly input?: CanonicalOpenAIResponsesPayload<TText>['input'];
  },
): Array<{ tool: OpenAIResponsesTool<string | TText>; path: string }> => [
  ...(payload.tools ?? []).map((tool, index) => ({ tool, path: `tools[${index}]` })),
  ...(payload.input ?? []).flatMap((item, inputIndex) =>
    item.type === 'additional_tools' || item.type === 'tool_search_output'
      ? item.tools.map((tool, toolIndex) => ({ tool, path: `input[${inputIndex}].tools[${toolIndex}]` }))
      : []),
];

export const collectOpenAIResponsesTools = <TText extends TextValue = string>(
  payload: {
    readonly tools?: CanonicalOpenAIResponsesPayload<TText>['tools'];
    readonly input?: CanonicalOpenAIResponsesPayload<TText>['input'];
  },
): OpenAIResponsesTool<string | TText>[] =>
  collectOpenAIResponsesToolEntries(payload).map(entry => entry.tool);

export function mapOpenAIResponsesTools(
  payload: CanonicalOpenAIResponsesPayload,
  transform: (tool: OpenAIResponsesTool) => OpenAIResponsesTool,
): CanonicalOpenAIResponsesPayload;
export function mapOpenAIResponsesTools<TText extends TextValue>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  transform: <ToolText extends TextValue>(tool: OpenAIResponsesTool<ToolText>) => OpenAIResponsesTool<ToolText>,
): CanonicalOpenAIResponsesPayload<TText>;
export function mapOpenAIResponsesTools<TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  transform: (tool: OpenAIResponsesTool<TText>) => OpenAIResponsesTool<TText>,
): CanonicalOpenAIResponsesPayload<TText> {
  const mapTools = <ToolText extends TextValue>(tools: OpenAIResponsesTool<ToolText>[]): OpenAIResponsesTool<ToolText>[] =>
    tools.map(tool => transform(tool as OpenAIResponsesTool<TText>) as OpenAIResponsesTool<ToolText>);
  const input = payload.input.map(item => {
    switch (item.type) {
    case 'additional_tools':
    case 'tool_search_output':
      return { ...item, tools: mapTools(item.tools) };
    default:
      return item;
    }
  });
  return {
    ...payload,
    input,
    ...(Array.isArray(payload.tools) ? { tools: mapTools(payload.tools) } : {}),
  };
}

// OpenAI Responses removed the former minLength on namespace tool descriptions
// and now permits an empty string. Upstreams that still enforce the older
// schema constraint call this helper to supply a deterministic description.
// https://github.com/openai/openai-openapi/commit/466c74a42f51c02f1927bc666815251dc53845dc
const fillEmptyNamespaceDescription = <TText extends TextValue>(tool: OpenAIResponsesTool<TText>): OpenAIResponsesTool<TText> =>
  tool.type === 'namespace' && tool.description === ''
    ? { ...tool, description: `Tools in the ${tool.name} namespace.` }
    : tool;

export const fillEmptyNamespaceDescriptions = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
): CanonicalOpenAIResponsesPayload<TText> =>
  mapOpenAIResponsesTools(payload, fillEmptyNamespaceDescription);
