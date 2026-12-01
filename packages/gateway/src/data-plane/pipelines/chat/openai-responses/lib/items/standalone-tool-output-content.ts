import { OpenAIResponsesInvalidInputError } from './invalid-input.ts';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesFunctionCallOutputItem,
  OpenAIResponsesInputContent,
} from '@floway-dev/protocols/openai-responses';

// Codex renders standalone additional context as a user message wrapped in
// `<external_{name}>` markers when `untrusted_as_tool_output` is disabled.
// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L59-L148
export const standaloneToolOutputContent = (
  item: OpenAIResponsesFunctionCallOutputItem,
  index: number,
): OpenAIResponsesInputContent[] => {
  // https://github.com/parthg1901/windlass/blob/758b8e94ac4d464a7bb62d41a13bd639de744ec3/docs/reference/responses-api.md?plain=1#L548-L549
  if (typeof item.name !== 'string' || item.name === '') {
    throw new OpenAIResponsesInvalidInputError(
      'A function call output without a call_id requires a name.',
      `input[${index}].name`,
    );
  }
  const open = `<external_${item.name}>`;
  const close = `</external_${item.name}>`;
  if (typeof item.output === 'string') return [{ type: 'input_text', text: `${open}${item.output}${close}` }];

  const content: OpenAIResponsesInputContent[] = [{ type: 'input_text', text: open }];
  for (const part of item.output) {
    const last = content.at(-1);
    if (part.type === 'input_text' && last?.type === 'input_text') {
      content[content.length - 1] = { ...last, text: `${last.text}${part.text}` };
    } else {
      content.push(part.type === 'input_text' ? { ...part } : part);
    }
  }
  const last = content.at(-1);
  if (last?.type === 'input_text') {
    content[content.length - 1] = { ...last, text: `${last.text}${close}` };
  } else {
    content.push({ type: 'input_text', text: close });
  }
  return content;
};

// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L35-L46
// https://github.com/openai/codex/issues/42088
export const lowerOpenAIResponsesStandaloneOutputInput = (
  input: CanonicalOpenAIResponsesInputItem[],
): { readonly input: CanonicalOpenAIResponsesInputItem[] } | { readonly failure: OpenAIResponsesInvalidInputError } => {
  if (!input.some(item => item.type === 'function_call_output' && item.call_id == null)) return { input };
  try {
    return {
      input: input.map((item, index): CanonicalOpenAIResponsesInputItem =>
        item.type === 'function_call_output' && item.call_id == null
          ? { type: 'message', role: 'user', content: standaloneToolOutputContent(item, index) }
          : item),
    };
  } catch (error) {
    if (!(error instanceof OpenAIResponsesInvalidInputError)) throw error;
    return { failure: error };
  }
};
