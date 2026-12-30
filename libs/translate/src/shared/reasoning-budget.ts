import { isJsonNumber, isRawNumber, type MaybeRaw } from '@floway-dev/json-shared';

export interface BudgetToEffortThresholds {
  readonly lowMax: number;
  readonly mediumMax: number;
  readonly highMax: number;
}

export const DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS: BudgetToEffortThresholds = Object.freeze({
  lowMax: 2048,
  mediumMax: 8192,
  highMax: 32768,
});

/**
 * Approximate numeric budgets using effort-tier upper bounds (defaulting to
 * 2048 / 8192 / 32768); zero maps to none, values above `highMax` map to xhigh.
 * Google budget ranges: https://ai.google.dev/gemini-api/docs/thinking
 * Community tier defaults:
 * https://github.com/krzysztofdudek/AutoReview/blob/9bf2ede3a960f5215645bedba41c591829053f5c/scripts/lib/providers/google.mjs#L4
 * https://github.com/BerriAI/litellm/blob/88e03e548716a45284597edf2b7f47a7e6a66d5f/litellm/constants.py#L184
 */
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

// Inverse approximation for targets that require a numeric token budget when
// the source protocol only stated a discrete effort tier.
export const budgetForReasoningEffort = (
  effort: string,
  thresholds: BudgetToEffortThresholds = DEFAULT_BUDGET_TO_EFFORT_THRESHOLDS,
): number => {
  switch (effort.toLowerCase()) {
  case 'none':
    return 0;
  case 'minimal':
    return Math.min(1024, thresholds.lowMax);
  case 'low':
    return thresholds.lowMax;
  case 'medium':
    return thresholds.mediumMax;
  case 'high':
    return thresholds.highMax;
  case 'xhigh':
  case 'max':
    return thresholds.highMax * 2;
  default:
    return thresholds.mediumMax;
  }
};
