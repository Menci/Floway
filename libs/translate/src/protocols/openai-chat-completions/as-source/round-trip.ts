import type { IRJSONObject, IRJSONValue } from '../../../ir/common/json.ts';
import type { ReplayContent } from '../../../round-trip/reference/types.ts';
import type { SidecarOccurrence } from '../../../round-trip/resolve.ts';
import { collectTextGroups, collectTextPlacementIndex, collectTextValueGroups, type TextContribution, type TextPlacementIndex } from '../../../round-trip/text-groups.ts';
import { createTurnDigestComputer, createTurnDigestVerifier } from '../../../round-trip/turn-digest.ts';
import { isTextValue, type TextValue } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsAssistantExtensions, OpenAIChatCompletionsAssistantMessage, OpenAIChatCompletionsAssistantOutputMessage, OpenAIChatCompletionsToolCallEx } from '@floway-dev/protocols/openai-chat-completions';

type UnspilledOpenAIChatCompletionsSourceAssistantTurn = (OpenAIChatCompletionsAssistantMessage | OpenAIChatCompletionsAssistantOutputMessage)
  & Pick<OpenAIChatCompletionsAssistantExtensions, 'reasoning' | 'reasoning_text' | 'reasoning_content' | 'reasoning_details'>;
type UnspilledOpenAIChatCompletionsReplayPart = NonNullable<Exclude<UnspilledOpenAIChatCompletionsSourceAssistantTurn['content'], string>>[number];
type OpenAIChatCompletionsReplayPart = NonNullable<Exclude<OpenAIChatCompletionsSourceAssistantTurn['content'], TextValue>>[number];
type OpenAIChatCompletionsTextGroup = 'text' | 'refusal';

const chatCompletionsTextGroup = (part: UnspilledOpenAIChatCompletionsReplayPart): TextContribution<OpenAIChatCompletionsTextGroup> =>
  part.type === 'text'
    ? { channel: part.type, field: 'text', text: part.text }
    : { channel: part.type, field: 'refusal', text: part.refusal };

const chatCompletionsTextValueGroup = (part: OpenAIChatCompletionsReplayPart): { readonly channel: OpenAIChatCompletionsTextGroup; readonly text: TextValue } =>
  part.type === 'text'
    ? { channel: part.type, text: part.text }
    : { channel: part.type, text: part.refusal };

export type OpenAIChatCompletionsSourceAssistantTurn = (OpenAIChatCompletionsAssistantMessage<TextValue> | OpenAIChatCompletionsAssistantOutputMessage)
  & Pick<OpenAIChatCompletionsAssistantExtensions<TextValue>, 'reasoning' | 'reasoning_text' | 'reasoning_content' | 'reasoning_details'>;

export type OpenAIChatCompletionsSidecarDetail = { type: 'reasoning.encrypted'; data: string; format: 'unknown'; index: 1 };

const reasoningFields = ['reasoning', 'reasoning_text', 'reasoning_content'] as const;

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const reasoningDetails = (turn: OpenAIChatCompletionsSourceAssistantTurn): unknown[] => Array.isArray(turn.reasoning_details) ? turn.reasoning_details : [];

const reasoningDetailsMaterial = (turn: OpenAIChatCompletionsSourceAssistantTurn): IRJSONObject[] => {
  const materials: IRJSONObject[] = [];
  for (const value of reasoningDetails(turn)) {
    const item = isRecord(value) ? value : undefined;
    if (item?.type === 'reasoning.summary' && typeof item.summary === 'string') materials.push({ type: item.type, summary: item.summary });
    else if (typeof item?.type === 'string') materials.push({ type: item.type });
    else materials.push({});
  }
  return materials;
};

const messageContentMaterial = (content: Exclude<UnspilledOpenAIChatCompletionsSourceAssistantTurn['content'], undefined>): IRJSONValue => {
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

const reasoningTextMaterial = (turn: UnspilledOpenAIChatCompletionsSourceAssistantTurn): IRJSONObject[] => {
  const materials: IRJSONObject[] = [];
  for (const field of reasoningFields) {
    if (!Object.hasOwn(turn, field)) continue;
    const value = turn[field];
    materials.push(value === undefined ? { field } : { field, value });
  }
  return materials;
};

const chatTurnDigestMaterialV1 = (turn: UnspilledOpenAIChatCompletionsSourceAssistantTurn): IRJSONObject => ({
  ...(Object.hasOwn(turn, 'content') && turn.content !== undefined ? { content: messageContentMaterial(turn.content) } : {}),
  ...(Object.hasOwn(turn, 'refusal') && turn.refusal !== undefined ? { refusal: turn.refusal } : {}),
  ...(turn.function_call != null
    ? { function_call: { name: turn.function_call.name, arguments: turn.function_call.arguments } }
    : turn.function_call === null ? { function_call: null } : {}),
  ...(turn.tool_calls !== undefined ? { tool_calls: turn.tool_calls.map(toolCallMaterial) } : {}),
  reasoningText: reasoningTextMaterial(turn),
  reasoningDetails: reasoningDetailsMaterial(turn),
});

const chatTurnDigestMaterialV2 = (turn: UnspilledOpenAIChatCompletionsSourceAssistantTurn): IRJSONObject => ({
  ...(turn.content != null ? { content: messageContentMaterial(turn.content) } : {}),
  ...(turn.refusal != null ? { refusal: turn.refusal } : {}),
  ...(turn.function_call != null
    ? { function_call: { name: turn.function_call.name, arguments: turn.function_call.arguments } }
    : {}),
  ...((turn.tool_calls?.length ?? 0) > 0 ? { tool_calls: turn.tool_calls!.map(toolCallMaterial) } : {}),
  reasoningText: reasoningTextMaterial(turn),
  reasoningDetails: reasoningDetailsMaterial(turn),
});

export const findOpenAIChatCompletionsSidecarOccurrences = (turn: OpenAIChatCompletionsSourceAssistantTurn): SidecarOccurrence<OpenAIChatCompletionsSourceAssistantTurn>[] => {
  const details = reasoningDetails(turn);
  return details.flatMap((detail, detailIndex) => !isRecord(detail) || detail.type !== 'reasoning.encrypted' || typeof detail.data !== 'string' ? [] : [{
    data: detail.data,
    withoutSidecar: () => ({ ...turn, reasoning_details: details.filter((_, index) => index !== detailIndex) }),
  }]);
};

export const computeOpenAIChatCompletionsTurnDigest = createTurnDigestComputer((turn: OpenAIChatCompletionsSourceAssistantTurn) =>
  chatTurnDigestMaterialV2(turn as UnspilledOpenAIChatCompletionsSourceAssistantTurn));

export const collectOpenAIChatCompletionsReplayContents = (turn: OpenAIChatCompletionsSourceAssistantTurn): ReplayContent[] => {
  const candidates: ReplayContent[] = [];
  const collectText = (value: TextValue | null | undefined): void => {
    if (isTextValue(value)) candidates.push(value);
  };
  if (isTextValue(turn.content)) collectText(turn.content);
  else if (Array.isArray(turn.content)) {
    for (const text of collectTextValueGroups(turn.content, chatCompletionsTextValueGroup).values()) candidates.push(text);
  }
  collectText(turn.refusal);
  for (const field of reasoningFields) collectText(turn[field]);
  for (const value of reasoningDetails(turn)) {
    if (isRecord(value) && value.type === 'reasoning.summary' && isTextValue(value.summary)) candidates.push(value.summary);
  }
  if (turn.function_call != null) collectText(turn.function_call.arguments);
  for (const call of turn.tool_calls ?? []) collectText(call.type === 'function' ? call.function.arguments : call.custom.input);
  return candidates;
};

export const verifyOpenAIChatCompletionsTurnDigest = createTurnDigestVerifier((turn: OpenAIChatCompletionsSourceAssistantTurn, version) => {
  const unspilled = turn as UnspilledOpenAIChatCompletionsSourceAssistantTurn;
  return version === 1 ? chatTurnDigestMaterialV1(unspilled) : chatTurnDigestMaterialV2(unspilled);
});

// Our carrier uses indexed OpenRouter reasoning_details.
// https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-details-api-shape
export const createOpenAIChatCompletionsSidecarDetails = (data: string): OpenAIChatCompletionsSidecarDetail[] =>
  [{ type: 'reasoning.encrypted', data, format: 'unknown', index: 1 }];

export const collectOpenAIChatCompletionsTextPlacements = (turn: UnspilledOpenAIChatCompletionsSourceAssistantTurn): TextPlacementIndex => {
  const views: TextPlacementIndex = new Map();
  if (Array.isArray(turn.content)) collectTextPlacementIndex(collectTextGroups(turn.content, chatCompletionsTextGroup), views);
  return views;
};
