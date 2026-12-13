import type { IRJSONObject } from '../../../ir/common/json.ts';
import type { ReplayContent } from '../../../round-trip/reference/types.ts';
import type { SidecarOccurrence } from '../../../round-trip/resolve.ts';
import { collectTextGroups, collectTextPlacementIndex, collectTextValueGroups, type TextContribution, type TextPlacementIndex } from '../../../round-trip/text-groups.ts';
import { createTurnDigestComputer, createTurnDigestVerifier, replayMaterialsByType, type TurnDigestMaterialProjector } from '../../../round-trip/turn-digest.ts';
import { isTextValue, type TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesInputItem, OpenAIResponsesAssistantInputContent, OpenAIResponsesInputContent, OpenAIResponsesOutputContentBlock, OpenAIResponsesOutputItemEx, OpenAIResponsesOutputReasoning } from '@floway-dev/protocols/openai-responses';

type OpenAIResponsesMessagePart<TText extends TextValue = string> =
  | OpenAIResponsesInputContent<TText>
  | OpenAIResponsesAssistantInputContent<TText>
  | OpenAIResponsesOutputContentBlock;
type OpenAIResponsesMessageTextGroup = 'input_text' | 'output_text' | 'refusal';

const responsesMessageTextGroup = <TText extends TextValue = string>(
  part: OpenAIResponsesMessagePart<TText>,
): TextContribution<OpenAIResponsesMessageTextGroup, string | TText> | undefined => {
  if (part.type === 'input_text' || part.type === 'output_text') return { channel: part.type, field: 'text', text: part.text };
  if (part.type === 'refusal') return { channel: part.type, field: 'refusal', text: part.refusal };
  return undefined;
};

const responsesReasoningTextGroup = <TText extends TextValue = string>(
  part: { readonly text: TText },
): TextContribution<'text', TText> => ({ channel: 'text', field: 'text', text: part.text });

export type OpenAIResponsesSourceAssistantItem<TText extends TextValue = string> = CanonicalOpenAIResponsesInputItem<TText> | OpenAIResponsesOutputItemEx;
export type OpenAIResponsesSourceAssistantTurn<TText extends TextValue = string> = OpenAIResponsesSourceAssistantItem<TText>[];

export type OpenAIResponsesSidecarItem = OpenAIResponsesOutputReasoning & { summary: []; encrypted_content: string };

type TypedReplayMaterial = IRJSONObject & { type: string };

export const isOpenAIResponsesEncryptedReasoning = <TText extends TextValue = string>(
  item: OpenAIResponsesSourceAssistantItem<TText>,
): item is Extract<OpenAIResponsesSourceAssistantItem<TText>, { type: 'reasoning' }> & { encrypted_content: string } =>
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
  includeStatus: boolean,
): TypedReplayMaterial => {
  const status = includeStatus ? replayItemStatus(item) : {};
  if (item.type === 'reasoning') return {
    type: item.type,
    ...status,
    summary: concatenateResponseText(item.summary),
    content: concatenateResponseText(item.content ?? []),
  };
  if (item.type === 'message') return {
    type: item.type,
    ...status,
    content: responseMessageMaterials(item.content),
  };
  if (item.type === 'function_call') return {
    type: item.type,
    ...status,
    call_id: item.call_id,
    name: item.name,
    ...(item.namespace === undefined ? {} : { namespace: item.namespace }),
    arguments: item.arguments,
  };
  if (item.type === 'custom_tool_call') return {
    type: item.type,
    ...status,
    call_id: item.call_id,
    name: item.name,
    ...(item.namespace === undefined ? {} : { namespace: item.namespace }),
    input: item.input,
  };
  if (item.type === 'image_generation_call') return item.result === undefined
    ? { type: item.type, ...status }
    : { type: item.type, ...status, result: item.result };
  return { type: item.type, ...status };
};

const responsesToolCallBucket = (material: TypedReplayMaterial): string =>
  material.type === 'function_call' || material.type === 'custom_tool_call' ? 'tool_call' : material.type;

// Authoritative stateless Responses clients omit response-only `status` fields
// when echoing history: Codex has no `status` on `ResponseItem::Reasoning`,
// VS Code omits `status` on assistant messages and function calls, and Vercel
// AI SDK omits `status` on messages, reasoning, function calls, and custom tool
// calls. v4 therefore excludes `status` from the Responses turn digest while
// keeping v1-v3 verification intact for previously issued sidecars.
// https://github.com/openai/codex/blob/44d12036a1f3982905710e776e14094b32ab309f/codex-rs/protocol/src/models.rs#L1187-L1200
// https://github.com/microsoft/vscode/blob/3dea94f77bd4081c662d86a5149862a6e4d965e7/extensions/copilot/src/platform/endpoint/node/responsesApi.ts#L432-L461
// https://github.com/vercel/ai/blob/768cd3ac4d4940cfe989a32d48dd3701d2ab835e/packages/openai/src/responses/convert-to-openai-responses-input.ts#L1152-L1178
const responsesTurnDigestMaterial: TurnDigestMaterialProjector<OpenAIResponsesSourceAssistantTurn> = (turn, version) => {
  const includeStatus = version < 4;
  return replayMaterialsByType(
    turn.map(item => replayItemMaterial(item, includeStatus)),
    version >= 3 ? responsesToolCallBucket : undefined,
  );
};

export const findOpenAIResponsesSidecarOccurrences = <Item extends OpenAIResponsesSourceAssistantItem<TextValue>>(
  turn: readonly Item[],
): SidecarOccurrence<Item[]>[] =>
  turn.flatMap((item, itemIndex) => !isOpenAIResponsesEncryptedReasoning(item) ? [] : [{
    data: item.encrypted_content,
    withoutSidecar: () => {
      const { encrypted_content: _encryptedContent, ...body } = item;
      return turn.flatMap((value, index) => index !== itemIndex ? [value]
        : item.summary.length === 0 && (item.content == null || item.content.length === 0) ? [] : [body as unknown as Item]);
    },
  }]);

export const computeOpenAIResponsesTurnDigest = createTurnDigestComputer(responsesTurnDigestMaterial);

export const collectOpenAIResponsesReplayContents = (turn: OpenAIResponsesSourceAssistantTurn<TextValue>): ReplayContent[] => {
  const candidates: ReplayContent[] = [];
  for (const item of turn) {
    if (item.type === 'message') {
      if (isTextValue(item.content)) candidates.push(item.content);
      else for (const text of collectTextValueGroups<OpenAIResponsesMessagePart<TextValue>, OpenAIResponsesMessageTextGroup>(item.content, responsesMessageTextGroup).values()) candidates.push(text);
    } else if (item.type === 'reasoning') {
      const summary = collectTextValueGroups(item.summary, responsesReasoningTextGroup).get('text');
      const content = collectTextValueGroups(item.content ?? [], responsesReasoningTextGroup).get('text');
      if (summary !== undefined) candidates.push(summary);
      if (content !== undefined) candidates.push(content);
    } else if (item.type === 'function_call') candidates.push(item.arguments);
    else if (item.type === 'custom_tool_call') candidates.push(item.input);
    else if (item.type === 'image_generation_call' && isTextValue(item.result)) candidates.push(item.result);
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

export const collectOpenAIResponsesTextPlacements = (turn: readonly OpenAIResponsesSourceAssistantItem[]): TextPlacementIndex => {
  const views: TextPlacementIndex = new Map();
  for (const item of turn) {
    if (item.type === 'message' && Array.isArray(item.content)) {
      collectTextPlacementIndex(collectTextGroups<OpenAIResponsesMessagePart, OpenAIResponsesMessageTextGroup>(item.content, responsesMessageTextGroup), views);
    } else if (item.type === 'reasoning') {
      collectTextPlacementIndex(collectTextGroups(item.summary, responsesReasoningTextGroup), views);
      if (item.content !== undefined) collectTextPlacementIndex(collectTextGroups(item.content, responsesReasoningTextGroup), views);
    }
  }
  return views;
};
