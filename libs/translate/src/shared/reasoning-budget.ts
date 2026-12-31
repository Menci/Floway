import { isJsonNumber, isRawNumber, type MaybeRaw } from '@floway-dev/json-shared';

export interface BudgetToEffortThresholds {
  readonly lowMax: number;
  readonly mediumMax: number;
  readonly highMax: number;
}

// Heuristic effort-tier upper bounds approximating numeric thinking budgets
// (our own heuristic; non-positive budgets map to `none`, values above
// `highMax` map to `xhigh`).
// Google budget ranges: https://ai.google.dev/gemini-api/docs/thinking
// Community reference points (LiteLLM 1024 / 2048 / 4096 / 8192 / 16384):
// https://github.com/BerriAI/litellm/blob/88e03e548716a45284597edf2b7f47a7e6a66d5f/litellm/constants.py#L183-L189
const DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS: BudgetToEffortThresholds = Object.freeze({
  lowMax: 2048,
  mediumMax: 8192,
  highMax: 32768,
});

export const reasoningEffortForBudget = (
  budget: MaybeRaw<number>,
  thresholds: BudgetToEffortThresholds = DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
): string => {
  if (!isJsonNumber(budget)) {
    throw new RangeError('reasoning_budget must be a JSON number');
  }
  const numeric = isRawNumber(budget) ? Number(budget.rawJSON) : budget;
  if (Number.isNaN(numeric)) {
    throw new RangeError('reasoning_budget must be a JSON number');
  }
  if (numeric <= 0) return 'none';
  if (numeric <= thresholds.lowMax) return 'low';
  if (numeric <= thresholds.mediumMax) return 'medium';
  if (numeric <= thresholds.highMax) return 'high';
  return 'xhigh';
};
