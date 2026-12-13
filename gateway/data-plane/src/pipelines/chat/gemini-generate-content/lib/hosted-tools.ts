import type { TextValue } from '@floway-dev/protocols/common';
import type {
  GeminiGenerateContentPayloadEx,
  GeminiGenerateContentToolGroup,
} from '@floway-dev/protocols/gemini-generate-content';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

export const GOOGLE_SEARCH_HOSTED_TOOL_KEYS = [
  'googleSearch',
  'googleSearchRetrieval',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

export const URL_CONTEXT_HOSTED_TOOL_KEYS = [
  'urlContext',
] as const satisfies readonly (keyof GeminiGenerateContentToolGroup)[];

export const GOOGLE_SEARCH_TOOL_TYPES = [
  'GOOGLE_SEARCH_WEB',
  'GOOGLE_SEARCH_IMAGE',
] as const;

export const URL_CONTEXT_TOOL_TYPES = [
  'URL_CONTEXT',
] as const;

export const googleSearchHostedToolEnabled = (
  targetApi: string,
  options: UpstreamOptionValues,
): boolean => targetApi !== 'geminiGenerateContent' || options.geminiGenerateContentWebSearch === 'shim';

export const urlContextHostedToolEnabled = (
  targetApi: string,
  options: UpstreamOptionValues,
): boolean => targetApi !== 'geminiGenerateContent' || options.geminiGenerateContentUrlContext === 'shim';

export const hasGoogleSearchDeclaration = (
  payload: GeminiGenerateContentPayloadEx<TextValue>,
): boolean =>
  (payload.tools ?? []).some(group => group.googleSearch !== undefined || group.googleSearchRetrieval !== undefined);

export const hasUrlContextDeclaration = (
  payload: GeminiGenerateContentPayloadEx<TextValue>,
): boolean =>
  (payload.tools ?? []).some(group => group.urlContext !== undefined);

export const hasServerToolInvocationHistory = (
  payload: GeminiGenerateContentPayloadEx<TextValue>,
  toolTypes: readonly string[],
): boolean =>
  (payload.contents ?? []).some(content =>
    (content.parts ?? []).some(part =>
      (part.toolCall !== undefined && toolTypes.includes(part.toolCall.toolType))
      || (part.toolResponse !== undefined && toolTypes.includes(part.toolResponse.toolType))));

export const wantsGeminiImageOutput = (
  payload: GeminiGenerateContentPayloadEx<TextValue>,
): boolean =>
  (payload.generationConfig?.responseModalities ?? []).some(
    modality => typeof modality === 'string' && modality.toUpperCase() === 'IMAGE',
  );
