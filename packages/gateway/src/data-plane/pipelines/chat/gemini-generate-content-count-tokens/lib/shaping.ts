import { klona } from 'klona/json';

import type {
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

const stripUnsupportedPartFieldsFromParts = (
  parts: readonly GeminiGenerateContentPart[],
): GeminiGenerateContentPart[] =>
  parts.flatMap<GeminiGenerateContentPart>(part => {
    const {
      fileData: _fileData,
      executableCode: _executableCode,
      codeExecutionResult: _codeExecutionResult,
      ...remaining
    } = part;
    return Object.keys(remaining).length > 0 ? [remaining as GeminiGenerateContentPart] : [];
  });

const stripUnsupportedToolsFromGroups = (
  tools: readonly GeminiGenerateContentToolGroup[],
): GeminiGenerateContentToolGroup[] =>
  tools.flatMap<GeminiGenerateContentToolGroup>(tool => {
    const {
      googleSearch: _googleSearch,
      googleSearchRetrieval: _googleSearchRetrieval,
      codeExecution: _codeExecution,
      computerUse: _computerUse,
      urlContext: _urlContext,
      fileSearch: _fileSearch,
      mcpServers: _mcpServers,
      googleMaps: _googleMaps,
      ...remaining
    } = tool;
    return remaining.functionDeclarations && remaining.functionDeclarations.length > 0
      ? [remaining]
      : [];
  });

export const stripGeminiTranslatedShape = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  const { safetySettings: _safetySettings, ...cloned } = klona(payload);
  if (cloned.contents !== undefined) {
    cloned.contents = cloned.contents.map(content =>
      content.parts === undefined
        ? content
        : { ...content, parts: stripUnsupportedPartFieldsFromParts(content.parts) });
  }
  if (cloned.systemInstruction?.parts !== undefined) {
    cloned.systemInstruction = {
      ...cloned.systemInstruction,
      parts: stripUnsupportedPartFieldsFromParts(cloned.systemInstruction.parts),
    };
  }
  if (cloned.tools !== undefined) {
    const cleanedTools = stripUnsupportedToolsFromGroups(cloned.tools);
    if (cleanedTools.length === 0) delete cloned.tools;
    else cloned.tools = cleanedTools;
  }
  return cloned;
};
