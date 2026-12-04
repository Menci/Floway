import type { IRJSONObject } from '../../../ir/common/json.ts';
import type { ReplayContent } from '../../../round-trip/reference/types.ts';
import type { SidecarOccurrence } from '../../../round-trip/resolve.ts';
import { collectTextGroups, collectTextPlacementIndex, type TextContribution, type TextPlacementIndex } from '../../../round-trip/text-groups.ts';
import { createTurnDigestComputer, createTurnDigestVerifier, replayMaterialsByType, type TurnDigestMaterialProjector } from '../../../round-trip/turn-digest.ts';
import type { CanonicalOpenAIResponsesInputItem, OpenAIResponsesInputContent, OpenAIResponsesOutputContentBlock, OpenAIResponsesOutputItemEx, OpenAIResponsesOutputReasoning } from '@floway-dev/protocols/openai-responses';

type OpenAIResponsesMessagePart = OpenAIResponsesInputContent | OpenAIResponsesOutputContentBlock;
type OpenAIResponsesMessageTextGroup = 'input_text' | 'output_text' | 'refusal';

const responsesMessageTextGroup = (part: OpenAIResponsesMessagePart): TextContribution<OpenAIResponsesMessageTextGroup> | undefined => {
  if (part.type === 'input_text' || part.type === 'output_text') return { channel: part.type, field: 'text', text: part.text };
  if (part.type === 'refusal') return { channel: part.type, field: 'refusal', text: part.refusal };
  return undefined;
};

const responsesReasoningTextGroup = <Part extends { readonly text: string }>(part: Part): TextContribution<'text'> =>
  ({ channel: 'text', field: 'text', text: part.text });

export type OpenAIResponsesSourceAssistantItem = CanonicalOpenAIResponsesInputItem | OpenAIResponsesOutputItemEx;
export type OpenAIResponsesSourceAssistantTurn = OpenAIResponsesSourceAssistantItem[];

export type OpenAIResponsesSidecarItem = OpenAIResponsesOutputReasoning & { summary: []; encrypted_content: string };

type TypedReplayMaterial = IRJSONObject & { type: string };

export const isOpenAIResponsesEncryptedReasoning = (item: OpenAIResponsesSourceAssistantItem): item is Extract<OpenAIResponsesSourceAssistantItem, { type: 'reasoning' }> & { encrypted_content: string } =>
  item.type === 'reasoning' && typeof item.encrypted_content === 'string';

const responseMessageMaterials = (content: string | OpenAIResponsesMessagePart[]): [string, TypedReplayMaterial[]][] => {
  if (typeof content === 'string') return [['output_text', [{ type: 'output_text', text: content }]]];
  const channels = collectTextGroups(content, responsesMessageTextGroup);
  const other: TypedReplayMaterial[] = [];
  for (const part of content) if (responsesMessageTextGroup(part) === undefined) other.push({ type: part.type });
  return replayMaterialsByType([
    ...[...channels].map(([type, channel]): TypedReplayMaterial => type === 'refusal' ? { type, refusal: channel.text } : { type, text: channel.text }),
    ...other,
  ]);
};

const concatenateResponseText = <Part extends object & { readonly text: string }>(parts: readonly Part[]): string =>
  collectTextGroups(parts, responsesReasoningTextGroup).get('text')?.text ?? '';

const replayItemStatus = (item: OpenAIResponsesSourceAssistantItem): { status?: string | null } =>
  'status' in item && item.status !== undefined ? { status: item.status } : {};

const replayItemMaterial = (
  item: OpenAIResponsesSourceAssistantItem,
  includeReasoningStatus: boolean,
): TypedReplayMaterial => {
  if (item.type === 'reasoning') return {
    type: item.type,
    ...(includeReasoningStatus ? replayItemStatus(item) : {}),
    summary: concatenateResponseText(item.summary),
    content: concatenateResponseText(item.content ?? []),
  };
  if (item.type === 'message') return {
    type: item.type,
    ...replayItemStatus(item),
    content: responseMessageMaterials(item.content),
  };
  if (item.type === 'function_call') return {
    type: item.type,
    ...replayItemStatus(item),
    call_id: item.call_id,
    name: item.name,
    ...(item.namespace === undefined ? {} : { namespace: item.namespace }),
    arguments: item.arguments,
  };
  if (item.type === 'custom_tool_call') return {
    type: item.type,
    ...replayItemStatus(item),
    call_id: item.call_id,
    name: item.name,
    ...(item.namespace === undefined ? {} : { namespace: item.namespace }),
    input: item.input,
  };
  if (item.type === 'image_generation_call') return item.result === undefined
    ? { type: item.type, ...replayItemStatus(item) }
    : { type: item.type, ...replayItemStatus(item), result: item.result };
  return { type: item.type, ...replayItemStatus(item) };
};

const responsesToolCallBucket = (material: TypedReplayMaterial): string =>
  material.type === 'function_call' || material.type === 'custom_tool_call' ? 'tool_call' : material.type;

// OpenAI declares `ResponseReasoningItem.status` optional and Codex's
// `ResponseItem::Reasoning` has no `status` field at all, so stateless clients
// drop `status` when echoing reasoning items back on subsequent turns.
// https://github.com/openai/openai-node/blob/f57c9651c8d22ae82cacca27317cfa7126491011/src/resources/responses/responses.ts#L7277-L7315
// https://github.com/openai/codex/blob/44d12036a1f3982905710e776e14094b32ab309f/codex-rs/protocol/src/models.rs#L1187-L1200
const responsesTurnDigestMaterial: TurnDigestMaterialProjector<OpenAIResponsesSourceAssistantTurn> = (turn, version) => {
  const includeReasoningStatus = version < 4;
  return replayMaterialsByType(
    turn.map(item => replayItemMaterial(item, includeReasoningStatus)),
    version >= 3 ? responsesToolCallBucket : undefined,
  );
};

export const findOpenAIResponsesSidecarOccurrences = (turn: OpenAIResponsesSourceAssistantTurn): SidecarOccurrence<OpenAIResponsesSourceAssistantTurn>[] =>
  turn.flatMap((item, itemIndex) => !isOpenAIResponsesEncryptedReasoning(item) ? [] : [{
    data: item.encrypted_content,
    withoutSidecar: () => {
      const { encrypted_content: _encryptedContent, ...body } = item;
      return turn.flatMap((value, index) => index !== itemIndex ? [value]
        : item.summary.length === 0 && (item.content == null || item.content.length === 0) ? [] : [body]);
    },
  }]);

export const computeOpenAIResponsesTurnDigest = createTurnDigestComputer(responsesTurnDigestMaterial);

export const collectOpenAIResponsesReplayContents = (turn: OpenAIResponsesSourceAssistantTurn): ReplayContent[] => {
  const candidates: ReplayContent[] = [];
  for (const item of turn) {
    if (item.type === 'message') {
      if (typeof item.content === 'string') candidates.push(item.content);
      else for (const channel of collectTextGroups(item.content, responsesMessageTextGroup).values()) candidates.push(channel.text);
    } else if (item.type === 'reasoning') {
      const summary = collectTextGroups(item.summary, responsesReasoningTextGroup).get('text');
      const content = collectTextGroups(item.content ?? [], responsesReasoningTextGroup).get('text');
      if (summary !== undefined) candidates.push(summary.text);
      if (content !== undefined) candidates.push(content.text);
    } else if (item.type === 'function_call') candidates.push(item.arguments);
    else if (item.type === 'custom_tool_call') candidates.push(item.input);
    else if (item.type === 'image_generation_call' && typeof item.result === 'string') candidates.push(item.result);
  }
  return candidates;
};

export const verifyOpenAIResponsesTurnDigest = createTurnDigestVerifier(responsesTurnDigestMaterial);

export const createOpenAIResponsesSidecarItem = (id: string, data: string): OpenAIResponsesSidecarItem => ({
  type: 'reasoning',
  id,
  summary: [],
  encrypted_content: data,
});

export const collectOpenAIResponsesTextPlacements = (turn: OpenAIResponsesSourceAssistantTurn): TextPlacementIndex => {
  const views: TextPlacementIndex = new Map();
  for (const item of turn) {
    if (item.type === 'message' && Array.isArray(item.content)) {
      collectTextPlacementIndex(collectTextGroups(item.content, responsesMessageTextGroup), views);
    } else if (item.type === 'reasoning') {
      collectTextPlacementIndex(collectTextGroups(item.summary, responsesReasoningTextGroup), views);
      if (item.content !== undefined) collectTextPlacementIndex(collectTextGroups(item.content, responsesReasoningTextGroup), views);
    }
  }
  return views;
};
