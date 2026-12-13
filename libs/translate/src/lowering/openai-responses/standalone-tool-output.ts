import type { OpenAIResponsesLoweredContentResult } from './agent-message.ts';
import type { LowerRequestResult } from '../types.ts';
import {
  concatTextValues,
  isTextValue,
  type TextValue,
} from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesFunctionCallOutputItem,
  OpenAIResponsesInputContent,
} from '@floway-dev/protocols/openai-responses';

// `LazyText` rides inside canonical wire slots until outbound serialization or
// cross-protocol translation so standalone-output wrapping stays O(1).
const asWireText = (value: TextValue): string => value as unknown as string;

// Codex renders standalone additional context as a user message wrapped in
// `<external_{name}>` markers when `untrusted_as_tool_output` is disabled.
// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L35-L46
// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L59-L148
// https://github.com/openai/codex/issues/42088
export const lowerOpenAIResponsesStandaloneToolOutputContent = (
  item: OpenAIResponsesFunctionCallOutputItem,
  index: number,
): OpenAIResponsesLoweredContentResult => {
  // Matches the OpenAI Responses rejection of a nameless standalone output.
  // https://github.com/parthg1901/windlass/blob/758b8e94ac4d464a7bb62d41a13bd639de744ec3/docs/reference/responses-api.md?plain=1#L548-L549
  if (typeof item.name !== 'string' || item.name === '') {
    return {
      ok: false,
      message: 'A function call output without a call_id requires a name.',
      param: `input[${index}].name`,
    };
  }
  const open = `<external_${item.name}>`;
  const close = `</external_${item.name}>`;
  if (isTextValue(item.output)) {
    return { ok: true, content: [{ type: 'input_text', text: asWireText(concatTextValues(open, item.output, close)) }] };
  }

  const content: OpenAIResponsesInputContent[] = [{ type: 'input_text', text: open }];
  for (const part of item.output) {
    const last = content.at(-1);
    if (part.type === 'input_text' && last?.type === 'input_text') {
      last.text = asWireText(concatTextValues(last.text, part.text));
    } else {
      content.push(part);
    }
  }
  const last = content.at(-1);
  if (last?.type === 'input_text') last.text = asWireText(concatTextValues(last.text, close));
  else content.push({ type: 'input_text', text: close });
  return { ok: true, content };
};

export const lowerOpenAIResponsesStandaloneToolOutputs = (
  payload: CanonicalOpenAIResponsesPayload,
): LowerRequestResult<CanonicalOpenAIResponsesPayload> => {
  if (!payload.input.some(item => item.type === 'function_call_output' && item.call_id == null)) {
    return { kind: 'unchanged' };
  }
  const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
  for (const [index, item] of payload.input.entries()) {
    if (item.type !== 'function_call_output' || item.call_id != null) {
      loweredInput.push(item);
      continue;
    }
    const lowered = lowerOpenAIResponsesStandaloneToolOutputContent(item, index);
    if (!lowered.ok) return { kind: 'error', message: lowered.message, param: lowered.param };
    loweredInput.push({ type: 'message', role: 'user', content: lowered.content });
  }
  return { kind: 'rewritten', payload: { ...payload, input: loweredInput } };
};
