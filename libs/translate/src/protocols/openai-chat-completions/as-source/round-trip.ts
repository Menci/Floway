import type { IRJSONObject, IRJSONValue } from '../../../ir/common/json.ts';
import type { ReplayContent } from '../../../round-trip/reference/types.ts';
import type { SidecarOccurrence } from '../../../round-trip/resolve.ts';
import { collectTextGroups, collectTextPlacementIndex, collectTextValueGroups, type TextContribution, type TextPlacementIndex } from '../../../round-trip/text-groups.ts';
import { createTurnDigestComputer, createTurnDigestVerifier } from '../../../round-trip/turn-digest.ts';
import { isJsonObject, isTextValue, type TextValue } from '@floway-dev/json-shared';
import type {
  OpenAIChatCompletionsAssistantContentPart,
  OpenAIChatCompletionsAssistantExtensions,
  OpenAIChatCompletionsAssistantMessage,
  OpenAIChatCompletionsAssistantOutputMessage,
  OpenAIChatCompletionsToolCallEx,
} from '@floway-dev/protocols/openai-chat-completions';

type OpenAIChatCompletionsTextGroup = 'text' | 'refusal';

const chatCompletionsTextGroup = <TText extends TextValue = string>(
  part: OpenAIChatCompletionsAssistantContentPart<TText>,
): TextContribution<OpenAIChatCompletionsTextGroup, TText> =>
  part.type === 'text'
    ? { channel: part.type, field: 'text', text: part.text }
    : { channel: part.type, field: 'refusal', text: part.refusal };

export type OpenAIChatCompletionsSourceAssistantTurn<TText extends TextValue = string> =
  (OpenAIChatCompletionsAssistantMessage<TText> | OpenAIChatCompletionsAssistantOutputMessage)
  & Pick<OpenAIChatCompletionsAssistantExtensions<TText>, 'reasoning' | 'reasoning_text' | 'reasoning_content' | 'reasoning_details' | 'reasoning_opaque' | 'thinking_blocks'>;

export type OpenAIChatCompletionsSidecarDetail = { type: 'reasoning.encrypted'; data: string; format: 'unknown'; index: 1 };
export type OpenAIChatCompletionsSidecarThinkingBlock = { type: 'redacted_thinking'; data: string };

const reasoningFields = ['reasoning', 'reasoning_text', 'reasoning_content'] as const;

const reasoningDetails = <TText extends TextValue = string>(turn: OpenAIChatCompletionsSourceAssistantTurn<TText>): unknown[] =>
  Array.isArray(turn.reasoning_details) ? turn.reasoning_details : [];

const reasoningDetailsMaterial = (turn: OpenAIChatCompletionsSourceAssistantTurn): IRJSONObject[] => {
  const materials: IRJSONObject[] = [];
  for (const value of reasoningDetails(turn)) {
    const item = isJsonObject(value) ? value : undefined;
    if (item?.type === 'reasoning.summary' && typeof item.summary === 'string') materials.push({ type: item.type, summary: item.summary });
    else if (typeof item?.type === 'string') materials.push({ type: item.type });
    else materials.push({});
  }
  return materials;
};

const messageContentMaterial = (content: Exclude<OpenAIChatCompletionsSourceAssistantTurn['content'], undefined>): IRJSONValue => {
  if (typeof content === 'string' || content === null) return content;
  const channels = collectTextGroups(content, chatCompletionsTextGroup);
  const parts: IRJSONObject[] = [];
  const text = channels.get('text');
  const refusal = channels.get('refusal');
  if (text !== undefined) parts.push({ type: 'text', text: text.text });
  if (refusal !== undefined) parts.push({ type: 'refusal', refusal: refusal.text });
  return parts;
};

const toolCallMaterial = (call: OpenAIChatCompletionsToolCallEx): IRJSONObject => call.type === 'function'
  ? { type: 'function', id: call.id, name: call.function.name, arguments: call.function.arguments }
  : { type: 'custom', id: call.id, name: call.custom.name, input: call.custom.input };

const reasoningTextMaterial = (turn: OpenAIChatCompletionsSourceAssistantTurn): IRJSONObject[] => {
  const materials: IRJSONObject[] = [];
  for (const field of reasoningFields) {
    if (!Object.hasOwn(turn, field)) continue;
    const value = turn[field];
    materials.push(value === undefined ? { field } : { field, value });
  }
  return materials;
};

const chatTurnDigestMaterialV1 = (turn: OpenAIChatCompletionsSourceAssistantTurn): IRJSONObject => ({
  ...(Object.hasOwn(turn, 'content') && turn.content !== undefined ? { content: messageContentMaterial(turn.content) } : {}),
  ...(Object.hasOwn(turn, 'refusal') && turn.refusal !== undefined ? { refusal: turn.refusal } : {}),
  ...(turn.function_call != null
    ? { function_call: { name: turn.function_call.name, arguments: turn.function_call.arguments } }
    : turn.function_call === null ? { function_call: null } : {}),
  ...(turn.tool_calls !== undefined ? { tool_calls: turn.tool_calls.map(toolCallMaterial) } : {}),
  reasoningText: reasoningTextMaterial(turn),
  reasoningDetails: reasoningDetailsMaterial(turn),
});

const chatTurnDigestMaterialV2 = (turn: OpenAIChatCompletionsSourceAssistantTurn): IRJSONObject => ({
  ...(turn.content != null ? { content: messageContentMaterial(turn.content) } : {}),
  ...(turn.refusal != null ? { refusal: turn.refusal } : {}),
  ...(turn.function_call != null
    ? { function_call: { name: turn.function_call.name, arguments: turn.function_call.arguments } }
    : {}),
  ...((turn.tool_calls?.length ?? 0) > 0 ? { tool_calls: turn.tool_calls!.map(toolCallMaterial) } : {}),
  reasoningText: reasoningTextMaterial(turn),
  reasoningDetails: reasoningDetailsMaterial(turn),
});

export const findOpenAIChatCompletionsSidecarOccurrences = <TText extends TextValue = string>(
  turn: OpenAIChatCompletionsSourceAssistantTurn<TText>,
): SidecarOccurrence<OpenAIChatCompletionsSourceAssistantTurn<TText>>[] => {
  const occurrences: SidecarOccurrence<OpenAIChatCompletionsSourceAssistantTurn<TText>>[] = [];
  const details = reasoningDetails(turn);
  for (let detailIndex = 0; detailIndex < details.length; detailIndex++) {
    const detail = details[detailIndex];
    if (!isJsonObject(detail) || detail.type !== 'reasoning.encrypted' || typeof detail.data !== 'string') continue;
    occurrences.push({
      data: detail.data,
      withoutSidecar: () => ({ ...turn, reasoning_details: details.filter((_, index) => index !== detailIndex) }),
    });
  }
  if (typeof turn.reasoning_opaque === 'string' && turn.reasoning_opaque !== '') {
    occurrences.push({
      data: turn.reasoning_opaque,
      withoutSidecar: () => {
        const { reasoning_opaque: _removed, ...rest } = turn;
        return rest;
      },
    });
  }
  if (Array.isArray(turn.thinking_blocks)) {
    const blocks = turn.thinking_blocks;
    for (let blockIndex = 0; blockIndex < blocks.length; blockIndex++) {
      const block = blocks[blockIndex];
      if (!isJsonObject(block) || block.type !== 'redacted_thinking' || typeof block.data !== 'string') continue;
      occurrences.push({
        data: block.data,
        withoutSidecar: () => {
          const remaining = blocks.filter((_, index) => index !== blockIndex);
          if (remaining.length === 0) {
            const { thinking_blocks: _removed, ...rest } = turn;
            return rest;
          }
          return { ...turn, thinking_blocks: remaining };
        },
      });
    }
  }
  return occurrences;
};

export const computeOpenAIChatCompletionsTurnDigest = createTurnDigestComputer(chatTurnDigestMaterialV2);

export const collectOpenAIChatCompletionsReplayContents = (turn: OpenAIChatCompletionsSourceAssistantTurn<TextValue>): ReplayContent[] => {
  const candidates: ReplayContent[] = [];
  const collectText = (value: TextValue | null | undefined): void => {
    if (isTextValue(value)) candidates.push(value);
  };
  if (isTextValue(turn.content)) collectText(turn.content);
  else if (Array.isArray(turn.content)) {
    for (const text of collectTextValueGroups(turn.content, chatCompletionsTextGroup).values()) candidates.push(text);
  }
  collectText(turn.refusal);
  for (const field of reasoningFields) collectText(turn[field]);
  for (const value of reasoningDetails(turn)) {
    if (isJsonObject(value) && value.type === 'reasoning.summary' && isTextValue(value.summary)) candidates.push(value.summary);
  }
  if (turn.function_call != null) collectText(turn.function_call.arguments);
  for (const call of turn.tool_calls ?? []) collectText(call.type === 'function' ? call.function.arguments : call.custom.input);
  return candidates;
};

export const verifyOpenAIChatCompletionsTurnDigest = createTurnDigestVerifier((turn: OpenAIChatCompletionsSourceAssistantTurn, version) =>
  version === 1 ? chatTurnDigestMaterialV1(turn) : chatTurnDigestMaterialV2(turn));

// Indexed OpenRouter `reasoning_details` carrier.
// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-details-api-shape
export const createOpenAIChatCompletionsSidecarDetails = (data: string): OpenAIChatCompletionsSidecarDetail[] =>
  [{ type: 'reasoning.encrypted', data, format: 'unknown', index: 1 }];

// LiteLLM/Anthropic `thinking_blocks` carrier.
// https://github.com/BerriAI/litellm/blob/cad87a900fbe8b99eba258e6ebb23f58225a8002/litellm/types/llms/openai.py#L653-L656
export const createOpenAIChatCompletionsSidecarThinkingBlocks = (data: string): OpenAIChatCompletionsSidecarThinkingBlock[] =>
  [{ type: 'redacted_thinking', data }];

export const collectOpenAIChatCompletionsTextPlacements = (turn: OpenAIChatCompletionsSourceAssistantTurn): TextPlacementIndex => {
  const views: TextPlacementIndex = new Map();
  if (Array.isArray(turn.content)) collectTextPlacementIndex(collectTextGroups(turn.content, chatCompletionsTextGroup), views);
  return views;
};
