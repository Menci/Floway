import type { IRJSONObject, IRJSONValue } from '../../../ir/common/json.ts';
import type { ReplayContent } from '../../../round-trip/reference/types.ts';
import type { SidecarOccurrence } from '../../../round-trip/resolve.ts';
import { collectTextGroups, collectTextPlacementIndex, collectTextValueGroups, type TextContribution, type TextPlacementIndex } from '../../../round-trip/text-groups.ts';
import { createTurnDigestComputer, replayMaterialsByType, createTurnDigestVerifier } from '../../../round-trip/turn-digest.ts';
import { isPlainJSONObject, requireJSONObject } from '../../../shared/json/object.ts';
import type { AnthropicMessagesAssistantContentBlock, AnthropicMessagesAssistantInputContentBlock, AnthropicMessagesAssistantMessage, AnthropicMessagesRedactedThinkingBlock } from '@floway-dev/protocols/anthropic-messages';
import { isTextValue, type TextValue } from '@floway-dev/protocols/common';

type AnthropicMessagesSourceAssistantMessage<TText extends TextValue = string> =
  | AnthropicMessagesAssistantMessage<TText>
  | { role: 'assistant'; content: AnthropicMessagesAssistantContentBlock<TText>[] };
type AnthropicMessagesReplayPart<TText extends TextValue = string> =
  | AnthropicMessagesAssistantInputContentBlock<TText>
  | AnthropicMessagesAssistantContentBlock<TText>;
type AnthropicMessagesTextGroup = 'text' | 'thinking';

const anthropicMessagesTextGroup = <TText extends TextValue = string>(
  part: AnthropicMessagesReplayPart<TText>,
): TextContribution<AnthropicMessagesTextGroup, TText> | undefined => {
  if (part.type === 'text') return { channel: part.type, field: 'text', text: part.text };
  if (part.type === 'thinking') return { channel: part.type, field: 'thinking', text: part.thinking };
  return undefined;
};

export type AnthropicMessagesSourceAssistantTurn<TText extends TextValue = string> =
  AnthropicMessagesSourceAssistantMessage<TText>[];

type TypedReplayMaterial = IRJSONObject & { type: string };

const messageTurnDigestMaterialV1 = (message: AnthropicMessagesSourceAssistantMessage): IRJSONValue => {
  const blocks: TypedReplayMaterial[] = [];
  if (typeof message.content === 'string') return replayMaterialsByType([{ type: 'text', text: message.content, citations: [] }]);
  const channels = collectTextGroups<AnthropicMessagesReplayPart, AnthropicMessagesTextGroup>(message.content, anthropicMessagesTextGroup);
  const citations: string[] = [];
  for (const block of message.content) {
    if (block.type === 'text') citations.push(...(block.citations?.map(citation => citation.cited_text) ?? []));
    else if (block.type === 'tool_use') blocks.push({ type: block.type, id: block.id, name: block.name, input: requireJSONObject(block.input) });
    else if (block.type !== 'thinking') blocks.push({ type: block.type });
  }
  const text = channels.get('text');
  const thinking = channels.get('thinking');
  if (text !== undefined) blocks.push({ type: 'text', text: text.text, citations });
  if (thinking !== undefined) blocks.push({ type: 'thinking', thinking: thinking.text });
  return replayMaterialsByType(blocks);
};

const messagesTurnDigestMaterialV1 = (turn: AnthropicMessagesSourceAssistantTurn): IRJSONValue =>
  turn.map(messageTurnDigestMaterialV1);

export const findAnthropicMessagesSidecarOccurrences = <TText extends TextValue = string>(
  turn: AnthropicMessagesSourceAssistantTurn<TText>,
): SidecarOccurrence<AnthropicMessagesSourceAssistantTurn<TText>>[] =>
  turn.flatMap((message, messageIndex) => {
    const content = message.content;
    return !Array.isArray(content) ? [] : content.flatMap((block, blockIndex) => block.type !== 'redacted_thinking' || typeof block.data !== 'string' ? [] : [{
      data: block.data,
      withoutSidecar: () => turn.map((item, index) => index === messageIndex
        ? { ...message, content: content.filter((_, index) => index !== blockIndex) } as AnthropicMessagesSourceAssistantMessage<TText>
        : item),
    }]);
  });

export const computeAnthropicMessagesTurnDigest = createTurnDigestComputer(messagesTurnDigestMaterialV1);

export const collectAnthropicMessagesReplayContents = (turn: AnthropicMessagesSourceAssistantTurn<TextValue>): ReplayContent[] => {
  const candidates: ReplayContent[] = [];
  for (const message of turn) {
    if (isTextValue(message.content)) candidates.push(message.content);
    else {
      for (const text of collectTextValueGroups<AnthropicMessagesReplayPart<TextValue>, AnthropicMessagesTextGroup>(message.content, anthropicMessagesTextGroup).values()) candidates.push(text);
      for (const block of message.content) {
        if (block.type === 'text') for (const citation of block.citations ?? []) candidates.push(citation.cited_text);
        else if (block.type === 'tool_use' && isPlainJSONObject(block.input)) candidates.push(block.input);
      }
    }
  }
  return candidates;
};

export const verifyAnthropicMessagesTurnDigest = createTurnDigestVerifier(messagesTurnDigestMaterialV1);

export const createAnthropicMessagesSidecarBlock = (data: string): AnthropicMessagesRedactedThinkingBlock => ({ type: 'redacted_thinking', data });

export const collectAnthropicMessagesTextPlacements = (turn: readonly AnthropicMessagesSourceAssistantMessage[]): TextPlacementIndex => {
  const views: TextPlacementIndex = new Map();
  for (const message of turn) {
    if (Array.isArray(message.content)) collectTextPlacementIndex(collectTextGroups<AnthropicMessagesReplayPart, AnthropicMessagesTextGroup>(message.content, anthropicMessagesTextGroup), views);
  }
  return views;
};
