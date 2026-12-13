import { chatTargetPicker } from '../../common/index.ts';
import type { TextValue } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPart,
  GeminiGenerateContentPayloadEx,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const geminiGenerateContentGenerateTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

const stripUnsupportedPartFieldsFromParts = <TPart extends GeminiGenerateContentPart<TextValue>>(
  parts: readonly TPart[],
): TPart[] => {
  const out: TPart[] = [];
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
      out.push(remaining as TPart);
    }
  }
  return out;
};

export const stripUnsupportedPartFieldsFromPayload = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
): GeminiGenerateContentPayloadEx<TText> => {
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

export const stripUnsupportedToolsFromPayload = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
): GeminiGenerateContentPayloadEx<TText> => {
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

export const stripSafetySettingsFromPayload = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
): GeminiGenerateContentPayloadEx<TText> => {
  if (payload.safetySettings === undefined) return payload;
  const { safetySettings: _safetySettings, ...rest } = payload;
  return rest;
};

export const shapeGeminiTranslatedPayload = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
): GeminiGenerateContentPayloadEx<TText> =>
  stripSafetySettingsFromPayload(
    stripUnsupportedToolsFromPayload(
      stripUnsupportedPartFieldsFromPayload(payload),
    ),
  );

// GenerateContent rejects setting `thinkingBudget` and `thinkingLevel` simultaneously,
// so disabling reasoning replaces `thinkingConfig` with `{ thinkingBudget: 0 }`.
// https://ai.google.dev/api/generate-content#ThinkingConfig
export const disableGeminiGenerateContentReasoningOnForcedToolChoice = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayloadEx<TText> => {
  if (!options.disableReasoningOnForcedToolChoice) return payload;
  if (payload.toolConfig?.functionCallingConfig?.mode !== 'ANY') return payload;
  return {
    ...payload,
    generationConfig: {
      ...payload.generationConfig,
      thinkingConfig: { thinkingBudget: 0 },
    },
  };
};

export const normalizeGeminiGenerateContentEmptyToolsToolChoice = <TText extends TextValue = string>(
  payload: GeminiGenerateContentPayloadEx<TText>,
  options: UpstreamOptionValues,
): GeminiGenerateContentPayloadEx<TText> => {
  if (!options.emptyToolsToolChoiceNone) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  return {
    ...payload,
    toolConfig: {
      ...payload.toolConfig,
      functionCallingConfig: { mode: 'NONE' },
    },
  };
};
