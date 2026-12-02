import type { OpenAICompletionsChoice, OpenAICompletionsResult, OpenAICompletionsUsage } from './index.ts';
import { finiteJsonNumberValue, isJsonObject, nonNegativeJsonInteger } from '../common/json.ts';
import type { Result } from '@floway-dev/pipeline';

const normalizeChoice = (choice: unknown, fallbackIndex: number): OpenAICompletionsChoice | undefined => {
  if (!isJsonObject(choice) || typeof choice.text !== 'string'
    || (choice.finish_reason != null && typeof choice.finish_reason !== 'string')) return undefined;
  const index = choice.index === undefined ? fallbackIndex : nonNegativeJsonInteger(choice.index);
  if (index === undefined) return undefined;
  return { ...choice, index, text: choice.text, finish_reason: choice.finish_reason ?? null };
};

const normalizeOptionalNumber = (value: unknown): unknown =>
  finiteJsonNumberValue(value) ?? value;

// Accept any JSON object usage shape without rejecting missing totals or
// metering anomalies so downstream usage accounting can degrade safely.
const normalizeUsage = (usage: unknown): OpenAICompletionsUsage | undefined => {
  if (!isJsonObject(usage)) return undefined;
  const normalized: Record<string, unknown> = { ...usage };
  if ('prompt_tokens' in usage) normalized.prompt_tokens = normalizeOptionalNumber(usage.prompt_tokens);
  if ('completion_tokens' in usage) normalized.completion_tokens = normalizeOptionalNumber(usage.completion_tokens);
  if ('total_tokens' in usage) normalized.total_tokens = normalizeOptionalNumber(usage.total_tokens);
  const details = usage.prompt_tokens_details;
  if (isJsonObject(details) && 'cached_tokens' in details) {
    normalized.prompt_tokens_details = {
      ...details,
      cached_tokens: normalizeOptionalNumber(details.cached_tokens),
    };
  }
  return normalized as unknown as OpenAICompletionsUsage;
};

const normalizeResult = (body: unknown): OpenAICompletionsResult | undefined => {
  if (!isJsonObject(body) || !Array.isArray(body.choices)) return undefined;
  if (body.id != null && typeof body.id !== 'string') return undefined;
  if (body.object != null && typeof body.object !== 'string') return undefined;
  if (body.model != null && typeof body.model !== 'string') return undefined;
  if (body.system_fingerprint != null && typeof body.system_fingerprint !== 'string') return undefined;
  const created = body.created == null ? undefined : finiteJsonNumberValue(body.created);
  if (body.created != null && created === undefined) return undefined;
  const choices = body.choices.map((choice, index) => normalizeChoice(choice, index));
  if (!choices.every(choice => choice !== undefined)) return undefined;
  const usage = body.usage == null ? body.usage : normalizeUsage(body.usage);
  if (body.usage != null && usage === undefined) return undefined;
  return {
    ...body,
    ...(created !== undefined && { created }),
    choices,
    ...(usage !== undefined && { usage }),
  } as unknown as OpenAICompletionsResult;
};

export const decodeOpenAICompletionsResult = (body: unknown): Result<OpenAICompletionsResult, Error> => {
  const value = normalizeResult(body);
  return value === undefined
    ? { ok: false, error: new Error('Invalid OpenAI Completions result envelope, choices or usage') }
    : { ok: true, value };
};
