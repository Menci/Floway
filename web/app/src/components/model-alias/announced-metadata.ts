import type { ControlPlaneModel } from '../../api/types';
import type { CatalogIndex } from '../models/catalog-index';
import { modelMatchesAliasKind, type AliasTarget, type AnnouncedMetadata, type ChatAliasRules } from '@floway-dev/gateway-contracts';
import type {
  ChatModelInfo,
  ModelKind,
  ModelLimits,
} from '@floway-dev/upstream-shared';

const intersectArrays = <T>(arrays: readonly (readonly T[])[]) => {
  if (!arrays.length) return [];
  return arrays[0]!.filter(value => arrays.slice(1).every(array => array.includes(value)));
};

const effectiveChat = (chat: ChatModelInfo | undefined, rules: ChatAliasRules): ChatModelInfo | undefined => {
  if (!chat?.reasoning || !rules.reasoning) return chat;
  const reasoning = { ...chat.reasoning };
  if (rules.reasoning.effort !== undefined) delete reasoning.effort;
  if (rules.reasoning.budget_tokens !== undefined) delete reasoning.budget_tokens;
  if (rules.reasoning.adaptive === true) delete reasoning.adaptive;
  return { ...chat, reasoning };
};

const intersectChat = (chats: readonly ChatModelInfo[]): ChatModelInfo | undefined => {
  const result: ChatModelInfo = {};
  if (chats.every(chat => chat.modalities)) {
    const input = intersectArrays(chats.map(chat => chat.modalities!.input));
    const output = intersectArrays(chats.map(chat => chat.modalities!.output));
    if (input.length && output.length) result.modalities = { input, output };
  }
  if (chats.every(chat => chat.image_detail_original !== undefined)) {
    result.image_detail_original = chats.every(chat => chat.image_detail_original === true);
  }
  if (chats.every(chat => chat.reasoning)) {
    const blocks = chats.map(chat => chat.reasoning!);
    const reasoning: NonNullable<ChatModelInfo['reasoning']> = {};
    if (blocks.every(block => block.effort)) {
      const supported = intersectArrays(blocks.map(block => block.effort!.supported));
      if (supported.length) {
        const defaults = new Set(blocks.map(block => block.effort!.default));
        const agreed = defaults.size === 1 ? [...defaults][0] : undefined;
        reasoning.effort = { supported, default: agreed && supported.includes(agreed) ? agreed : supported[0]! };
      }
    }
    if (blocks.every(block => block.budget_tokens)) {
      const budgets = blocks.map(block => block.budget_tokens!);
      if (budgets.every(budget => budget.min !== undefined && budget.max !== undefined)) {
        const min = Math.max(...budgets.map(budget => budget.min!));
        const max = Math.min(...budgets.map(budget => budget.max!));
        if (min <= max) reasoning.budget_tokens = { min, max };
      }
    }
    for (const field of ['adaptive', 'mandatory'] as const) {
      const [value, ...others] = new Set(blocks.map(block => block[field]));
      if (value !== undefined && others.length === 0) reasoning[field] = value;
    }
    if (Object.keys(reasoning).length) result.reasoning = reasoning;
  }
  return Object.keys(result).length ? result : undefined;
};

export const computeAnnouncedMetadata = (
  targets: readonly AliasTarget[],
  kind: ModelKind,
  catalog: CatalogIndex,
): AnnouncedMetadata => {
  // Image aliases announce neither token limits nor chat capabilities.
  if (kind === 'image') return {};
  const available = targets
    .map(target => ({ target, model: catalog.get(target.target_model_id) }))
    .filter((entry): entry is { target: AliasTarget; model: ControlPlaneModel } =>
      entry.model !== undefined && modelMatchesAliasKind(entry.model, kind));
  if (!available.length) return {};
  const limits: ModelLimits = {};
  for (const key of ['max_context_window_tokens', 'max_prompt_tokens', 'max_output_tokens'] as const) {
    const values = available.map(({ model }) => model.limits[key]);
    if (values.every((value): value is number => value !== undefined)) limits[key] = Math.min(...values);
  }
  const out: AnnouncedMetadata = {};
  if (Object.keys(limits).length) out.limits = limits;
  if (kind === 'chat') {
    const chats = available.map(({ target, model }) => effectiveChat(model.chat, target.rules));
    if (chats.every((chat): chat is ChatModelInfo => chat !== undefined)) {
      const chat = intersectChat(chats);
      if (chat !== undefined) out.chat = chat;
    }
  }
  return out;
};
