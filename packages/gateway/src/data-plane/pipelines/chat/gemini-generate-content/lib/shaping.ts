import type { ModelCandidate } from '../../../../models/resolution.ts';
import { applyGeminiGenerateContentRoleCompatibility } from '../../common/lib/role-compatibility.ts';
import { chatTargetPicker } from '../../common/lib/target-picker.ts';
import { FAST_SERVICE_TIER, isFastServiceTier, type AliasRules } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';

export const geminiGenerateContentTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
]);

export const geminiGenerateContentCountTokensTargetPicker = chatTargetPicker([
  'geminiGenerateContent',
  'anthropicMessages',
]);

// Gemini names its reasoning levels on `thinkingConfig.thinkingLevel` in
// uppercase; `none` disables thinking with a zero budget. Open-string presets
// outside this map travel verbatim.
// https://ai.google.dev/api/generate-content#ThinkingConfig
const GEMINI_GENERATE_CONTENT_THINKING_LEVELS = new Map<string, string>([
  ['minimal', 'MINIMAL'],
  ['low', 'LOW'],
  ['medium', 'MEDIUM'],
  ['high', 'HIGH'],
  ['xhigh', 'XHIGH'],
]);

export const applyGeminiGenerateContentAliasRules = (
  payload: GeminiGenerateContentPayload,
  rules: AliasRules,
): GeminiGenerateContentPayload => {
  const reasoning = rules.reasoning;
  const serviceTier = rules.serviceTier;
  if (reasoning === undefined && serviceTier === undefined) return payload;

  let next = payload;
  if (reasoning !== undefined) {
    const { effort, budget_tokens: budgetTokens } = reasoning;
    const baseThinkingConfig = next.generationConfig?.thinkingConfig ?? {};
    const thinkingConfig: NonNullable<NonNullable<GeminiGenerateContentPayload['generationConfig']>['thinkingConfig']> = {
      ...baseThinkingConfig,
    };
    if (effort !== undefined) {
      delete thinkingConfig.thinkingBudget;
      if (effort.toLowerCase() === 'none') {
        delete thinkingConfig.thinkingLevel;
        thinkingConfig.thinkingBudget = 0;
      } else {
        thinkingConfig.thinkingLevel = GEMINI_GENERATE_CONTENT_THINKING_LEVELS.get(effort.toLowerCase()) ?? effort;
      }
    }
    if (budgetTokens !== undefined) {
      delete thinkingConfig.thinkingLevel;
      thinkingConfig.thinkingBudget = budgetTokens;
    }
    next = {
      ...next,
      generationConfig: {
        ...next.generationConfig,
        thinkingConfig,
      },
    };
  }

  if (serviceTier !== undefined) {
    // Gemini's ServiceTier enum knows `priority` and rejects `fast` with a 400.
    // https://ai.google.dev/api/generate-content#ServiceTier
    next = {
      ...next,
      serviceTier: isFastServiceTier(serviceTier) ? FAST_SERVICE_TIER : serviceTier,
    };
  }

  return next;
};

export const shapeGeminiGenerateContentNativeRequest = (
  payload: GeminiGenerateContentPayload,
  candidate: ModelCandidate,
): GeminiGenerateContentPayload => {
  let next = applyGeminiGenerateContentRoleCompatibility(payload, candidate.model.enabledFlags);
  if (candidate.rules !== undefined) {
    next = applyGeminiGenerateContentAliasRules(next, candidate.rules);
  }
  return next;
};

// --- Translation-only field cleanups ---
// Native Gemini upstreams enforce safetySettings, file/code parts, and Gemini
// built-in tool groups themselves; translated targets have no slot for them.

const stripUnsupportedFieldsFromPart = (part: GeminiGenerateContentPart): GeminiGenerateContentPart | null => {
  if (part.fileData === undefined && part.executableCode === undefined && part.codeExecutionResult === undefined) {
    return part;
  }
  const {
    fileData: _fileData,
    executableCode: _executableCode,
    codeExecutionResult: _codeExecutionResult,
    ...rest
  } = part;
  return Object.keys(rest).length > 0 ? (rest as GeminiGenerateContentPart) : null;
};

const stripUnsupportedFieldsFromParts = (
  parts: readonly GeminiGenerateContentPart[],
): GeminiGenerateContentPart[] => {
  const next: GeminiGenerateContentPart[] = [];
  for (const part of parts) {
    const cleaned = stripUnsupportedFieldsFromPart(part);
    if (cleaned !== null) next.push(cleaned);
  }
  return next;
};

export const stripUnsupportedPartFields = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  const contents = Array.isArray(payload.contents)
    ? payload.contents.map(content => (
        content.parts === undefined
          ? content
          : { ...content, parts: stripUnsupportedFieldsFromParts(content.parts) }
      ))
    : payload.contents;
  const systemInstruction = payload.systemInstruction?.parts === undefined
    ? payload.systemInstruction
    : { ...payload.systemInstruction, parts: stripUnsupportedFieldsFromParts(payload.systemInstruction.parts) };

  return {
    ...payload,
    contents,
    ...(systemInstruction !== undefined ? { systemInstruction } : {}),
  };
};

const stripUnsupportedCapabilitiesFromTool = (tool: GeminiGenerateContentToolGroup): GeminiGenerateContentToolGroup => {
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

export const stripUnsupportedTools = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  if (!payload.tools) return payload;
  const tools = payload.tools
    .map(stripUnsupportedCapabilitiesFromTool)
    .filter(tool => tool.functionDeclarations && tool.functionDeclarations.length > 0);
  if (tools.length === 0) {
    const { tools: _removed, ...rest } = payload;
    return rest;
  }
  return { ...payload, tools };
};

export const stripSafetySettings = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => {
  if (payload.safetySettings === undefined) return payload;
  const { safetySettings: _removed, ...rest } = payload;
  return rest;
};

export const stripGeminiUnsupportedFieldsForTranslation = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload =>
  stripSafetySettings(stripUnsupportedTools(stripUnsupportedPartFields(payload)));

// --- Translated response thought-part suppression ---

const hasGeminiEventPayload = (event: GeminiGenerateContentStreamEvent): boolean => {
  if ('error' in event) return true;
  return (event.candidates?.length ?? 0) > 0
    || event.usageMetadata !== undefined
    || event.modelVersion !== undefined
    || event.responseId !== undefined
    || event.promptFeedback !== undefined
    || event.modelStatus !== undefined;
};

export const suppressGeminiThoughtPartsEvent = (
  event: GeminiGenerateContentStreamEvent,
): GeminiGenerateContentStreamEvent | null => {
  if ('error' in event) return event;
  const candidates = event.candidates?.flatMap(candidate => {
    if (candidate.content?.parts === undefined) return [candidate];
    const parts = candidate.content.parts.filter(part => part.thought !== true);
    if (parts.length === 0 && candidate.finishReason === undefined) return [];
    return [{
      ...candidate,
      content: { ...candidate.content, parts },
    }];
  });
  const next: GeminiGenerateContentStreamEvent = {
    ...event,
    ...(candidates !== undefined ? { candidates } : {}),
  };
  return hasGeminiEventPayload(next) ? next : null;
};
