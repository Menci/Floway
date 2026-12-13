import { hashOpenAIResponsesJson } from '@floway-dev/gateway-repo';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import { encodeHex, type TextValue } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesAssistantInputContent,
} from '@floway-dev/protocols/openai-responses';

// Codex treats the presence of this response header as the signal that the
// server-reported usage already accounts for historical encrypted reasoning,
// so the client must not add its own estimate before deciding to compact.
// https://github.com/openai/codex/blob/a9b0815167c27ab13719dd12d13b63e02b70d221/codex-rs/codex-api/src/sse/responses.rs#L31-L87
// https://github.com/openai/codex/blob/a9b0815167c27ab13719dd12d13b63e02b70d221/codex-rs/codex-api/src/endpoint/responses_websocket.rs#L489-L539
export const OPENAI_RESPONSES_REASONING_INCLUDED_HEADER = 'x-reasoning-included';
export const OPENAI_RESPONSES_REASONING_INCLUDED_VALUE = 'true';

// One client response can span several upstream calls behind hosted tools,
// so the source boundary owns one envelope id independently of output items.
export const createOpenAIResponsesResponseId = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `resp_${encodeHex(bytes)}`;
};

export const openaiResponsesItemId = (item: object): string | null => {
  const id = 'id' in item ? item.id : undefined;
  return typeof id === 'string' && id.length > 0 ? id : null;
};

export const hashOpenAIResponsesItem = (item: unknown, polyHashKey: PolyHashKey): string =>
  hashOpenAIResponsesJson(item, polyHashKey);

export const createOpenAIResponsesStorageKey = (): string => {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `stored_${encodeHex(bytes)}`;
};

// Some upstream OpenAI Responses implementations (Copilot's compaction translation
// and Azure-native compaction) emit assistant messages whose content blocks carry
// `type: 'input_text'` rather than `type: 'output_text'`, then refuse those same
// items when echoed back as input. Normalize assistant `input_text` -> `output_text`
// while leaving user/system/developer messages untouched.
const normalizeAssistantContentBlocks = <TText extends TextValue>(
  content: TText | OpenAIResponsesAssistantInputContent<TText>[],
): TText | OpenAIResponsesAssistantInputContent<TText>[] => {
  if (!Array.isArray(content)) return content;
  let mutated = false;
  const next = content.map(block => {
    if (block.type !== 'input_text') return block;
    mutated = true;
    return { ...block, type: 'output_text' as const };
  });
  return mutated ? next : content;
};

const normalizeAssistantItem = <TText extends TextValue>(
  item: CanonicalOpenAIResponsesInputItem<TText>,
): CanonicalOpenAIResponsesInputItem<TText> => {
  if (item.type !== 'message' || item.role !== 'assistant') return item;
  const next = normalizeAssistantContentBlocks(item.content);
  return next === item.content ? item : { ...item, content: next } as CanonicalOpenAIResponsesInputItem<TText>;
};

export const normalizeAssistantInputText = <TText extends TextValue = string>(
  input: readonly CanonicalOpenAIResponsesInputItem<TText>[],
): CanonicalOpenAIResponsesInputItem<TText>[] => {
  let mutated = false;
  const next = input.map(item => {
    const replaced = normalizeAssistantItem(item);
    if (replaced !== item) mutated = true;
    return replaced;
  });
  return mutated ? next : (input as CanonicalOpenAIResponsesInputItem<TText>[]);
};
