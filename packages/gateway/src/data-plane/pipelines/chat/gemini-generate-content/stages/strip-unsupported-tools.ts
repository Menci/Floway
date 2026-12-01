import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';
import type { ChatTargetApi } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

const stripToolCapabilities = (tool: GeminiGenerateContentToolGroup): GeminiGenerateContentToolGroup => {
  const {
    googleSearch: _googleSearch,
    googleSearchRetrieval: _googleSearchRetrieval,
    codeExecution: _codeExecution,
    computerUse: _computerUse,
    urlContext: _urlContext,
    fileSearch: _fileSearch,
    mcpServers: _mcpServers,
    googleMaps: _googleMaps,
    ...rest
  } = tool;
  return rest;
};

export const stripUnsupportedToolsFromPayload = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  if (payload.tools === undefined) return payload;
  const tools = payload.tools
    .map(stripToolCapabilities)
    .filter(tool => tool.functionDeclarations !== undefined && tool.functionDeclarations.length > 0);
  const { tools: _tools, ...rest } = payload;
  return tools.length === 0 ? rest : { ...rest, tools };
};

export const stripGeminiGenerateContentUnsupportedTools = defineStage({
  name: 'geminiGenerateContent.strip-unsupported-tools',
  through: {
    request: {
      needs: {
        payload: required<GeminiGenerateContentPayload>(),
        target: required<ChatTargetApi>(),
      },
      provides: { payload: required<GeminiGenerateContentPayload>() },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => facts.target === 'geminiGenerateContent'
    ? scope.next(facts)
    : scope.next({ ...facts, payload: stripUnsupportedToolsFromPayload(facts.payload) }),
});
