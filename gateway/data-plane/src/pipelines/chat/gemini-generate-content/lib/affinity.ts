import { createPartAffinity } from '../../common/index.ts';
import { isTextValue, isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import type {
  GeminiGenerateContentContent,
  GeminiGenerateContentPart,
  GeminiGenerateContentPayload,
} from '@floway-dev/protocols/gemini-generate-content';

export const {
  unwrap: unwrapGeminiGenerateContentAffinity,
  project: projectGeminiGenerateContentAffinityIngress,
} = createPartAffinity<
  GeminiGenerateContentPayload<TextValue>,
  GeminiGenerateContentContent<TextValue>,
  GeminiGenerateContentPart<TextValue>
>({
  turns: payload => payload.contents ?? [],
  withTurns: (payload, contents) => ({ ...payload, contents }),
  parts: content => content.role === 'model' ? content.parts : undefined,
  withParts: (content, parts) => ({ ...content, parts }),
  carrier: part => ({
    slot: 'thoughtSignature',
    domain: 'gemini-generate-content.part.thoughtSignature',
    value: typeof part.thoughtSignature === 'string' && part.thoughtSignature !== '' ? part.thoughtSignature : undefined,
  }),
  reasoning: part => part.thought === true && part.functionCall === undefined && part.functionResponse === undefined,
  remove: part => {
    const { thoughtSignature: _signature, ...remaining } = part;
    const { text, thought: _thought, ...data } = remaining;
    if ((isTextValue(text) && isTextValueNonEmpty(text)) || Object.keys(data).length > 0) return remaining;
  },
});
