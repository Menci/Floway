import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesAssistantInputContent,
} from '@floway-dev/protocols/openai-responses';

// Some upstreams emit assistant compaction messages with `type: 'input_text'`
// and then refuse those items when replayed as input. Rewrite assistant
// `input_text` blocks to `output_text` while preserving user/system/developer
// messages unchanged.
const normalizeAssistantContentBlocks = (
  content: string | OpenAIResponsesAssistantInputContent[],
): string | OpenAIResponsesAssistantInputContent[] => {
  if (typeof content === 'string') return content;
  let mutated = false;
  const next = content.map(block => {
    if (block.type !== 'input_text') return block;
    mutated = true;
    return { ...block, type: 'output_text' as const };
  });
  return mutated ? next : content;
};

const normalizeItem = (item: CanonicalOpenAIResponsesInputItem): CanonicalOpenAIResponsesInputItem => {
  if (item.type !== 'message' || item.role !== 'assistant') return item;
  const next = normalizeAssistantContentBlocks(item.content);
  return next === item.content ? item : { ...item, content: next };
};

export const normalizeAssistantInputText = (
  input: CanonicalOpenAIResponsesInputItem[],
): CanonicalOpenAIResponsesInputItem[] => {
  let mutated = false;
  const next = input.map(item => {
    const replaced = normalizeItem(item);
    if (replaced !== item) mutated = true;
    return replaced;
  });
  return mutated ? next : input;
};
