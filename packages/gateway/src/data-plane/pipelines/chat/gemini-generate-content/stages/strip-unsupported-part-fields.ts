import { chatFactsFor } from '../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import type {
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';
import type { ChatTargetApi } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'geminiGenerateContent'>();

const stripPartFields = (parts: readonly GeminiGenerateContentPart[]): GeminiGenerateContentPart[] =>
  parts.flatMap(part => {
    const {
      fileData: _fileData,
      executableCode: _executableCode,
      codeExecutionResult: _codeExecutionResult,
      ...rest
    } = part;
    return Object.keys(rest).length > 0 ? [rest as GeminiGenerateContentPart] : [];
  });

export const stripUnsupportedPartFieldsFromPayload = (
  payload: GeminiGenerateContentPayload,
): GeminiGenerateContentPayload => ({
  ...payload,
  ...(payload.contents !== undefined
    ? {
        contents: payload.contents.map(content =>
          content.parts !== undefined ? { ...content, parts: stripPartFields(content.parts) } : content),
      }
    : {}),
  ...(payload.systemInstruction?.parts !== undefined
    ? {
        systemInstruction: {
          ...payload.systemInstruction,
          parts: stripPartFields(payload.systemInstruction.parts),
        },
      }
    : {}),
});

export const stripGeminiGenerateContentUnsupportedPartFields = defineStage({
  name: 'geminiGenerateContent.strip-unsupported-part-fields',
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
    : scope.next({ ...facts, payload: stripUnsupportedPartFieldsFromPayload(facts.payload) }),
});
