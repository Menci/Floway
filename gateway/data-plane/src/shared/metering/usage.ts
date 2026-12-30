import {
  currentHour,
  sumInputTokenQuantities,
  tokenUsageQuantities,
  usageMetrics,
  type MeteredModelIdentity,
  type TokenUsage,
  type UsageQuantities,
} from '@floway-dev/gateway-contracts';
import { getRepo, type Repo } from '@floway-dev/gateway-repo';
import { isJsonObject, readFiniteJsonNumber } from '@floway-dev/json-shared';
import { priceRequest, type PricingContext } from '@floway-dev/pricing';

const TOKEN_USAGE_KEYS = ['input', 'input_cache_read', 'input_cache_write', 'input_cache_write_1h', 'input_image', 'output', 'output_image'] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

// Drop zero / undefined token categories so a usage map only carries the metrics
// actually billed. `tier` (a non-numeric service-tier marker) survives the
// filter so service-tier selector entries resolve at recording time.
export const tokenUsage = (counts: TokenUsage): TokenUsage => {
  const out: TokenUsage = {};
  for (const key of TOKEN_USAGE_KEYS) {
    const value = counts[key] ?? 0;
    if (value > 0) out[key] = value;
  }
  if (counts.tier != null) out.tier = counts.tier;
  return out;
};

// Cache-read / cache-write token counts pulled from an OpenAI-shaped `usage`
// block. The field name and nesting depth vary by upstream; this helper
// hides the variants so the per-API extractor (openai-completions)
// sees a single normalized pair regardless of which provider answered.
//
// Cache-read candidates, in order of preference:
//   - `prompt_tokens_details.cached_tokens` — OpenAI canonical (vLLM, llama.cpp,
//     SGLang, Gemini OpenAI-compat, xAI, Mistral, OpenRouter, Groq, Cerebras,
//     Zhipu, Doubao, Qwen main, …).
//   - `prompt_cache_hit_tokens`             — DeepSeek (paired with
//     `prompt_cache_miss_tokens`; `prompt_tokens` is `hit + miss`).
//   - `cached_tokens`                       — Moonshot / Kimi, Cohere v2 native,
//     Qwen Singapore legacy (top-level, no wrapper).
//
// Cache-write candidates, in order of preference:
//   - `prompt_tokens_details.cache_creation_input_tokens` — the Anthropic
//     messages → openai-chat-completions translation pair forwards the native
//     Anthropic field name under OpenAI's wrapper.
//   - `prompt_tokens_details.cache_write_tokens`           — OpenRouter
//     (Anthropic / Gemini-explicit / Alibaba-routed).
//
// Each count is a subset of `prompt_tokens`, so subtracting them in the
// caller recovers the disjoint bare-input metric. Upstreams that report
// no cache fields at all (Together, Perplexity, SiliconFlow, TGI, Ollama-
// compat, plus most providers without a cache layer) fall through to zero,
// leaving the whole prompt count on the bare input bucket.
export const openAICacheTokensFromUsage = (usage: unknown): {
  readonly cacheRead: number;
  readonly cacheWrite: number;
} => {
  if (!isJsonObject(usage)) return { cacheRead: 0, cacheWrite: 0 };
  const details = isJsonObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details : undefined;
  return {
    cacheRead: firstNumber([details?.cached_tokens, usage.prompt_cache_hit_tokens, usage.cached_tokens]),
    cacheWrite: firstNumber([details?.cache_creation_input_tokens, details?.cache_write_tokens]),
  };
};

const firstNumber = (candidates: readonly unknown[]): number => {
  for (const candidate of candidates) {
    const parsed = readFiniteJsonNumber(candidate);
    if (parsed !== undefined) return parsed;
  }
  return 0;
};

// Which convention the upstream's own `total_tokens` corroborates, or null
// when the totals cannot separate the two.
//
// OpenAI counts the cache buckets inside the input total; Anthropic counts
// them alongside it, and a gateway projecting an Anthropic-shaped upstream
// onto an OpenAI-shaped wire can carry that convention across. `total_tokens`
// is the one field that witnesses which one the rest of the payload was
// computed under, because only one of the two sums can reach it: with a
// non-zero cache count the inclusive sum and the exclusive sum differ by
// exactly that count, so at most one matches. With no cache count the two
// conventions coincide and there is nothing to decide.
//
// This is a statement about one response, not a classification of the
// upstream. That is enough, because the two conventions agree on every
// response where the verdict is unavailable.
export const cachedTokenConventionFromTotals = (counts: {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number | undefined;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}): 'inclusive' | 'exclusive' | null => {
  const { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite } = counts;
  const cached = cacheRead + cacheWrite;
  if (totalTokens === undefined || cached === 0) return null;
  const inclusive = inputTokens + outputTokens === totalTokens;
  const exclusive = inputTokens + cached + outputTokens === totalTokens;
  // Neither sum reaching the total means the upstream computes it on some
  // third basis and witnesses nothing.
  if (inclusive === exclusive) return null;
  return inclusive ? 'inclusive' : 'exclusive';
};

interface CachedTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number | undefined;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

// Decides whether to fold the cache buckets back into the input total.
//
// Positive evidence folds on its own: a response whose totals witness the
// exclusive convention is repaired whether or not anyone flagged the upstream,
// because the alternative is either a torn stream or an input count silently
// short by the cached prefix. The flag is what settles the responses whose
// totals witness nothing — an upstream that omits `total_tokens` or computes
// it on some third basis.
//
// The two remaining states are both errors, and neither may pass silently.
// Evidence that contradicts the declaration means the flag is set on an
// upstream that does not want it, and folding there over-charges the operator
// for cached input at the full input rate. A cache count larger than the input
// total with nothing to explain it underflows the split downstream regardless;
// raising it here names the flag, which the underflow at the split cannot do
// without the gateway's flag vocabulary leaking into `protocols`.
//
// An upstream that reported the input total exclusively AND recomputed
// `total_tokens` to match it would read as inclusive here and raise even
// though the flag is right for it. No such upstream has been observed: the two
// producers of the exclusive shape both leave a total that witnesses it —
// Portkey sums all four buckets
// (https://github.com/Portkey-AI/gateway/blob/669825cbe89ee51569918b8f78a9db486fd69dd4/src/providers/anthropic/chatComplete.ts#L612-L627),
// and Charm Hyper passes the upstream's own total through untouched. Should
// one appear, it announces itself as this error rather than as a wrong bill.
export const foldsExclusiveCacheTokens = (
  declaredExclusive: boolean,
  counts: CachedTokenCounts,
  identity: string,
): boolean => {
  const verdict = cachedTokenConventionFromTotals(counts);
  const cached = counts.cacheRead + counts.cacheWrite;
  const figures = `${identity}: input=${counts.inputTokens} cached=${cached} output=${counts.outputTokens} total=${counts.totalTokens ?? 'absent'}`;

  if (declaredExclusive && verdict === 'inclusive') {
    throw new RangeError(`usageCachedTokensAccounting is set to exclusive, but total_tokens says this upstream already counts the cache buckets inside the input total; folding would over-charge input by ${cached} tokens — set usageCachedTokensAccounting to auto for ${figures}`);
  }
  if (declaredExclusive || verdict === 'exclusive') return true;
  if (cached > counts.inputTokens) {
    throw new RangeError(`cache counts exceed the input total and total_tokens does not say the cache buckets are reported outside it; if they are, set usageCachedTokensAccounting to exclusive for ${figures}`);
  }
  return false;
};

export type ReasoningTokensAccounting = 'auto' | 'inclusive' | 'exclusive';

interface ReasoningTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number | undefined;
  readonly reasoningTokens: number;
}

// Which convention `total_tokens` corroborates for `reasoning_tokens` (using
// the already-normalized inclusive `inputTokens`), or null when `total_tokens`
// is absent, `reasoningTokens` is zero, or neither sum matches.
export const reasoningTokenConventionFromTotals = (
  counts: ReasoningTokenCounts,
): 'inclusive' | 'exclusive' | null => {
  const { inputTokens, outputTokens, totalTokens, reasoningTokens } = counts;
  if (totalTokens === undefined || reasoningTokens === 0) return null;
  const inclusive = inputTokens + outputTokens === totalTokens;
  const exclusive = inputTokens + outputTokens + reasoningTokens === totalTokens;
  if (inclusive === exclusive) return null;
  return inclusive ? 'inclusive' : 'exclusive';
};

// Decides whether to fold `reasoning_tokens` back into the output total so
// billing and downstream wire projection always observe OpenAI's inclusive
// `completion_tokens` / `output_tokens` convention.
//
// - `auto`: folds when `total_tokens` witnesses exclusive reporting; throws if
//   `reasoningTokens > outputTokens` without an exclusive `total_tokens`
//   witness (impossible under inclusive accounting).
// - `inclusive`: never folds (overrides a noisy `total_tokens`), still throwing
//   if `reasoningTokens > outputTokens`.
// - `exclusive`: always folds (supports upstreams that exclude reasoning from
//   both `completion_tokens` and `total_tokens`, or omit `total_tokens`).
export const foldsExclusiveReasoningTokens = (
  accounting: ReasoningTokensAccounting,
  counts: ReasoningTokenCounts,
  identity: string,
): boolean => {
  if (counts.reasoningTokens === 0) return false;
  if (accounting === 'exclusive') return true;

  const figures = `${identity}: input=${counts.inputTokens} output=${counts.outputTokens} reasoning=${counts.reasoningTokens} total=${counts.totalTokens ?? 'absent'}`;
  if (accounting === 'inclusive') {
    if (counts.reasoningTokens > counts.outputTokens) {
      throw new RangeError(`usageReasoningTokensAccounting is set to inclusive, but reasoning_tokens exceeds the output total; if reasoning_tokens is reported outside output, set usageReasoningTokensAccounting to exclusive for ${figures}`);
    }
    return false;
  }

  const verdict = reasoningTokenConventionFromTotals(counts);
  if (verdict === 'exclusive') return true;
  if (counts.reasoningTokens > counts.outputTokens) {
    throw new RangeError(`reasoning_tokens exceeds the output total and total_tokens does not say reasoning_tokens are reported outside it; if they are, set usageReasoningTokensAccounting to exclusive for ${figures}`);
  }
  return false;
};

export interface UsageMeasurement {
  readonly quantities: UsageQuantities;
  readonly serviceTier?: string | null;
}

export const requestOnlyUsageMeasurement = (): UsageMeasurement => ({
  quantities: {},
});

export const tokenUsageMeasurement = (usage: TokenUsage | null): UsageMeasurement => {
  const { tier, ...tokens } = usage ?? {};
  return {
    quantities: tokenUsageQuantities(tokens),
    ...(tier !== undefined ? { serviceTier: tier } : {}),
  };
};

const pricingContextFromUsage = (measurement: UsageMeasurement): PricingContext => {
  const inputTokens = sumInputTokenQuantities(measurement.quantities);
  return {
    ...(measurement.serviceTier !== undefined ? { serviceTier: measurement.serviceTier } : {}),
    ...(inputTokens !== null ? { inputTokens } : {}),
  };
};

export const recordUsage = async (
  keyId: string,
  modelIdentity: MeteredModelIdentity,
  measurement: UsageMeasurement,
  repo: Repo = getRepo(),
): Promise<void> => {
  const priced = priceRequest(modelIdentity.pricing, pricingContextFromUsage(measurement));
  const metrics = usageMetrics(measurement.quantities, priced.rates);
  await Promise.all([
    repo.usage.record({
      keyId,
      model: modelIdentity.model,
      upstream: modelIdentity.upstream,
      hour: currentHour(),
      pricingSelector: priced.selector,
      requests: 1,
      metrics,
    }),
    repo.apiKeys.setLastUsedAt(keyId, new Date().toISOString()),
  ]);
};

// The complete, canonical view of what an upstream turn cost, read from that
// upstream's own usage in its own protocol. Pricing reads this and nothing
// else — in particular it never reads the usage Floway sends the client, which
// is a wire projection whose protocol may have no field for a bucket we are
// billed for: an Anthropic 1-hour cache write reaching an OpenAI Responses
// client, or a cache-write count reaching Gemini, which has none.
//
// Counts are exclusive — `input` excludes `cacheRead` and both cache-write
// buckets — because that is how the buckets are priced, rather than how any
// one protocol happens to report its totals.
export interface BillableUsage {
  input: number;
  inputImage?: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  output: number;
  outputImage?: number;
  tier?: string;
}

export const tokenUsageFromBillableUsage = (billable: BillableUsage | undefined): TokenUsage | null =>
  billable === undefined ? null : tokenUsage({
    input: billable.input,
    ...(billable.inputImage !== undefined ? { input_image: billable.inputImage } : {}),
    input_cache_read: billable.cacheRead,
    input_cache_write: billable.cacheWrite,
    input_cache_write_1h: billable.cacheWrite1h,
    output: billable.output,
    ...(billable.outputImage !== undefined ? { output_image: billable.outputImage } : {}),
    ...(billable.tier !== undefined ? { tier: billable.tier } : {}),
  });
