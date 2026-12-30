import type { ControlPlaneModel } from '../../api/types';
import type { CatalogIndex } from '../models/catalog-index';
import type { AliasTarget, AnnouncedMetadata, GenerationAliasRules } from '@floway-dev/gateway-contracts';
import type {
  GenerationModelInfo,
  ModelKind,
  ModelLimits,
} from '@floway-dev/upstream-shared';

const intersectArrays = <T>(arrays: readonly (readonly T[])[]) => {
  if (!arrays.length) return [];
  return arrays[0]!.filter(value => arrays.slice(1).every(array => array.includes(value)));
};

const effectiveGeneration = (
  generation: GenerationModelInfo | undefined,
  rules: GenerationAliasRules,
): GenerationModelInfo | undefined => {
  if (!generation?.reasoning || !rules.reasoning) return generation;
  const reasoning = { ...generation.reasoning };
  if (rules.reasoning.effort !== undefined) delete reasoning.effort;
  if (rules.reasoning.budget_tokens !== undefined) delete reasoning.budget_tokens;
  if (rules.reasoning.adaptive === true) delete reasoning.adaptive;
  if (reasoning.effort === undefined && reasoning.budget_tokens === undefined && reasoning.adaptive !== true) {
    const { reasoning: _dropped, ...rest } = generation;
    return Object.keys(rest).length ? rest : undefined;
  }
  return { ...generation, reasoning };
};

const intersectGeneration = (generations: readonly GenerationModelInfo[]): GenerationModelInfo | undefined => {
  const result: GenerationModelInfo = {};
  if (generations.every(generation => generation.modalities)) {
    const input = intersectArrays(generations.map(generation => generation.modalities!.input));
    const output = intersectArrays(generations.map(generation => generation.modalities!.output));
    if (input.length && output.length) result.modalities = { input, output };
  }
  if (generations.every(generation => generation.image_detail_original !== undefined)) {
    result.image_detail_original = generations.every(generation => generation.image_detail_original === true);
  }
  if (generations.every(generation => generation.reasoning)) {
    const blocks = generations.map(generation => generation.reasoning!);
    const reasoning: NonNullable<GenerationModelInfo['reasoning']> = {};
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
    if (blocks.every(block => block.adaptive === true)) reasoning.adaptive = true;
    if (Object.keys(reasoning).length) {
      if (blocks.every(block => block.can_disable === true)) reasoning.can_disable = true;
      result.reasoning = reasoning;
    }
  }
  return Object.keys(result).length ? result : undefined;
};

export const computeAnnouncedMetadata = (
  targets: readonly AliasTarget[],
  kind: ModelKind,
  catalog: CatalogIndex,
): AnnouncedMetadata => {
  const available = targets
    .map(target => ({ target, model: catalog.get(target.target_model_id) }))
    .filter((entry): entry is { target: AliasTarget; model: ControlPlaneModel } =>
      entry.model?.kind === kind);
  if (!available.length) return {};
  const limits: ModelLimits = {};
  for (const key of ['max_context_window_tokens', 'max_prompt_tokens', 'max_output_tokens'] as const) {
    const values = available.map(({ model }) => model.limits[key]);
    if (values.every((value): value is number => value !== undefined)) limits[key] = Math.min(...values);
  }
  const out: AnnouncedMetadata = {};
  if (Object.keys(limits).length) out.limits = limits;
  if (kind === 'generation') {
    const generations = available.map(({ target, model }) => effectiveGeneration(model.generation, target.rules));
    if (generations.every((generation): generation is GenerationModelInfo => generation !== undefined)) {
      const generation = intersectGeneration(generations);
      if (generation !== undefined) out.generation = generation;
    }
  }
  return out;
};
