import { chatTargetPicker } from '../../common/index.ts';
import type {
  GeminiGenerateContentPart,
  GeminiGenerateContentPayloadEx,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';
import { hasFlag, type FlagId } from '@floway-dev/upstream';

export const geminiGenerateContentGenerateTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

const stripUnsupportedPartFieldsFromParts = (
  parts: readonly GeminiGenerateContentPart[],
): GeminiGenerateContentPart[] => {
  const out: GeminiGenerateContentPart[] = [];
  for (const part of parts) {
    if (
      part.fileData === undefined
      && part.executableCode === undefined
      && part.codeExecutionResult === undefined
    ) {
      out.push(part);
      continue;
    }
    const {
      fileData: _fileData,
      executableCode: _executableCode,
      codeExecutionResult: _codeExecutionResult,
      ...remaining
    } = part;
    if (Object.keys(remaining).length > 0) {
      out.push(remaining as GeminiGenerateContentPart);
    }
  }
  return out;
};

export const stripUnsupportedPartFieldsFromPayload = (
  payload: GeminiGenerateContentPayloadEx,
): GeminiGenerateContentPayloadEx => {
  let contentsChanged = false;
  const contents = payload.contents.map(content => {
    if (content.parts === undefined) return content;
    const stripped = stripUnsupportedPartFieldsFromParts(content.parts);
    const same = stripped.length === content.parts.length
      && stripped.every((part, idx) => part === content.parts![idx]);
    if (same) return content;
    contentsChanged = true;
    return { ...content, parts: stripped };
  });

  let systemInstruction = payload.systemInstruction;
  if (systemInstruction?.parts !== undefined) {
    const stripped = stripUnsupportedPartFieldsFromParts(systemInstruction.parts);
    const same = stripped.length === systemInstruction.parts.length
      && stripped.every((part, idx) => part === systemInstruction!.parts![idx]);
    if (!same) {
      systemInstruction = { ...systemInstruction, parts: stripped };
    }
  }

  if (!contentsChanged && systemInstruction === payload.systemInstruction) return payload;
  return {
    ...payload,
    ...(contentsChanged ? { contents } : {}),
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
  };
};

const stripUnsupportedToolCapabilities = (
  tool: GeminiGenerateContentToolGroup,
): GeminiGenerateContentToolGroup | null => {
  if (!tool.functionDeclarations || tool.functionDeclarations.length === 0) return null;
  if (
    tool.googleSearch === undefined
    && tool.googleSearchRetrieval === undefined
    && tool.codeExecution === undefined
    && tool.computerUse === undefined
    && tool.urlContext === undefined
    && tool.fileSearch === undefined
    && tool.mcpServers === undefined
    && tool.googleMaps === undefined
  ) {
    return tool;
  }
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
  return remaining;
};

export const stripUnsupportedToolsFromPayload = (
  payload: GeminiGenerateContentPayloadEx,
): GeminiGenerateContentPayloadEx => {
  if (payload.tools === undefined) return payload;
  const tools = payload.tools.flatMap(tool => {
    const cleaned = stripUnsupportedToolCapabilities(tool);
    return cleaned === null ? [] : [cleaned];
  });
  if (tools.length === 0) {
    const { tools: _tools, ...rest } = payload;
    return rest;
  }
  const same = tools.length === payload.tools.length
    && tools.every((tool, idx) => tool === payload.tools![idx]);
  return same ? payload : { ...payload, tools };
};

export const stripSafetySettingsFromPayload = (
  payload: GeminiGenerateContentPayloadEx,
): GeminiGenerateContentPayloadEx => {
  if (payload.safetySettings === undefined) return payload;
  const { safetySettings: _safetySettings, ...rest } = payload;
  return rest;
};

export const shapeGeminiTranslatedPayload = (
  payload: GeminiGenerateContentPayloadEx,
): GeminiGenerateContentPayloadEx =>
  stripSafetySettingsFromPayload(
    stripUnsupportedToolsFromPayload(
      stripUnsupportedPartFieldsFromPayload(payload),
    ),
  );

// GenerateContent rejects setting `thinkingBudget` and `thinkingLevel` simultaneously,
// so disabling reasoning replaces `thinkingConfig` with `{ thinkingBudget: 0 }`.
// https://ai.google.dev/api/generate-content#ThinkingConfig
export const disableGeminiGenerateContentReasoningOnForcedToolChoice = (
  payload: GeminiGenerateContentPayloadEx,
  flags: readonly FlagId[],
): GeminiGenerateContentPayloadEx => {
  if (!hasFlag(flags, 'disable-reasoning-on-forced-tool-choice')) return payload;
  if (payload.toolConfig?.functionCallingConfig?.mode !== 'ANY') return payload;
  return {
    ...payload,
    generationConfig: {
      ...payload.generationConfig,
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
};

export const normalizeGeminiGenerateContentEmptyToolsToolChoice = (
  payload: GeminiGenerateContentPayloadEx,
  flags: readonly FlagId[],
): GeminiGenerateContentPayloadEx => {
  if (!hasFlag(flags, 'empty-tools-tool-choice-none')) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return {
    ...payload,
    toolConfig: {
      ...payload.toolConfig,
      functionCallingConfig: { mode: 'NONE' },
    },
  };
};
