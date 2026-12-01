import type { Repo, TokenUsage, UsageQuantities } from '../../../../repo/types.ts';
import { tokenUsageQuantities, usageMetrics } from '../../../../repo/usage-metrics.ts';
import { asJsonObject, type JsonObject, readJsonNumber } from '../../../../shared/json-helpers.ts';
import { priceRequest, type BillableUsage, type PricingRuntimeFacts } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';
import type { TelemetryModelIdentity, UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream';

export const currentHour = (): string => new Date().toISOString().slice(0, 13);

const TOKEN_USAGE_KEYS = [
  'input',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_image',
  'output',
  'output_image',
] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

const INPUT_TOKEN_USAGE_KEYS = [
  'input',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_image',
] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

export const tokenUsage = (counts: TokenUsage): TokenUsage => {
  const out: TokenUsage = {};
  for (const key of TOKEN_USAGE_KEYS) {
    const value = counts[key] ?? 0;
    if (value > 0) out[key] = value;
  }
  if (counts.tier != null) out.tier = counts.tier;
  return out;
};

export interface OpenAICacheTokens {
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

interface OpenAIUsageWithCacheVariants {
  prompt_tokens_details?: {
    cached_tokens?: unknown;
    cache_creation_input_tokens?: unknown;
    cache_write_tokens?: unknown;
  };
  prompt_cache_hit_tokens?: unknown;
  cached_tokens?: unknown;
}

const firstNumber = (candidates: readonly unknown[]): number => {
  for (const candidate of candidates) {
    if (typeof candidate === 'number') return candidate;
  }
  return 0;
};

export const openAICacheTokensFromUsage = (usage: unknown): OpenAICacheTokens => {
  if (!usage || typeof usage !== 'object') return { cacheRead: 0, cacheWrite: 0 };
  const u = usage as OpenAIUsageWithCacheVariants;
  return {
    cacheRead: firstNumber([u.prompt_tokens_details?.cached_tokens, u.prompt_cache_hit_tokens, u.cached_tokens]),
    cacheWrite: firstNumber([u.prompt_tokens_details?.cache_creation_input_tokens, u.prompt_tokens_details?.cache_write_tokens]),
  };
};

export type CachedTokenConvention = 'inclusive' | 'exclusive';

export interface CachedTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number | undefined;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export const cachedTokenConventionFromTotals = (counts: CachedTokenCounts): CachedTokenConvention | null => {
  const { inputTokens, outputTokens, totalTokens, cacheRead, cacheWrite } = counts;
  const cached = cacheRead + cacheWrite;
  if (totalTokens === undefined || cached === 0) return null;
  const inclusive = inputTokens + outputTokens === totalTokens;
  const exclusive = inputTokens + cached + outputTokens === totalTokens;
  if (inclusive === exclusive) return null;
  return inclusive ? 'inclusive' : 'exclusive';
};

// Decides whether to fold exclusive cache buckets back into the input total.
// Never throws RangeError on third-party usage anomalies: logs a warning and
// degrades safely (avoiding both inclusive over-charging and downstream split
// underflow when cached counts exceed reported input tokens).
export const shouldFoldExclusiveCacheTokens = (
  declaredExclusive: boolean,
  counts: CachedTokenCounts,
  identity: string,
  warn: (message: string) => void,
): boolean => {
  const verdict = cachedTokenConventionFromTotals(counts);
  const cached = counts.cacheRead + counts.cacheWrite;
  const figures = `${identity}: input=${counts.inputTokens} cached=${cached} output=${counts.outputTokens} total=${counts.totalTokens ?? 'absent'}`;

  if (declaredExclusive && verdict === 'inclusive') {
    if (cached > counts.inputTokens) {
      warn(`usage-exclusive-cached-tokens conflicts with total_tokens, and cache counts exceed input; folding to prevent split underflow for ${figures}`);
      return true;
    }
    warn(`usage-exclusive-cached-tokens is enabled, but total_tokens already includes cached tokens; skipping exclusive fold for ${figures}`);
    return false;
  }
  if (declaredExclusive || verdict === 'exclusive') return true;
  if (cached > counts.inputTokens) {
    warn(`cache counts exceed input total without exclusive total_tokens witness; folding to prevent split underflow (enable usage-exclusive-cached-tokens if upstream reports exclusive counts) for ${figures}`);
    return true;
  }
  return false;
};

export interface UsageMeasurement {
  readonly quantities: UsageQuantities;
  readonly pricingFacts: PricingRuntimeFacts;
  readonly dumpTokenUsage: TokenUsage | null;
}

export const requestOnlyUsageMeasurement = (): UsageMeasurement => ({
  quantities: {},
  pricingFacts: {},
  dumpTokenUsage: null,
});

export const tokenUsageMeasurement = (usage: TokenUsage | null): UsageMeasurement => {
  const { tier, ...tokens } = usage ?? {};
  const inputTokens = INPUT_TOKEN_USAGE_KEYS.reduce((sum, key) => sum + (tokens[key] ?? 0), 0);
  return {
    quantities: tokenUsageQuantities(tokens),
    pricingFacts: { serviceTier: tier, inputTokens },
    dumpTokenUsage: usage,
  };
};

export const tokenUsageFromBillableUsage = (billable: BillableUsage | null | undefined): TokenUsage | null =>
  billable == null ? null : tokenUsage({
    input: billable.input,
    input_cache_read: billable.cacheRead,
    input_cache_write: billable.cacheWrite,
    input_cache_write_1h: billable.cacheWrite1h,
    output: billable.output,
    ...(billable.tier !== undefined ? { tier: billable.tier } : {}),
  });

export const tokenUsageFromOpenAIEmbeddingsBody = (body: unknown): TokenUsage | null => {
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const promptTokens = (usage as { prompt_tokens?: unknown }).prompt_tokens;
  return typeof promptTokens === 'number' ? tokenUsage({ input: promptTokens }) : null;
};

interface ImagesUsageShape {
  input_tokens?: unknown;
  output_tokens?: unknown;
  input_tokens_details?: unknown;
  output_tokens_details?: unknown;
}

const splitModalityCounts = (
  textUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  imageUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  total: number | undefined,
  details: unknown,
): TokenUsage | null => {
  if (total === undefined) return {};
  if (details === undefined) return { [textUsageKey]: total };
  if (!details || typeof details !== 'object') return null;
  const { text_tokens: text, image_tokens: image } = details as { text_tokens?: unknown; image_tokens?: unknown };
  if (text !== undefined && typeof text !== 'number') return null;
  if (image !== undefined && typeof image !== 'number') return null;
  if (text === undefined && image === undefined) return { [textUsageKey]: total };
  return { [textUsageKey]: text ?? 0, [imageUsageKey]: image ?? 0 };
};

export const tokenUsageFromOpenAIImagesBody = (body: unknown): TokenUsage | null => {
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const {
    input_tokens: inputTotal,
    output_tokens: outputTotal,
    input_tokens_details: inputDetails,
    output_tokens_details: outputDetails,
  } = usage as ImagesUsageShape;

  if (inputTotal !== undefined && typeof inputTotal !== 'number') return null;
  if (outputTotal !== undefined && typeof outputTotal !== 'number') return null;
  if (inputTotal === undefined && outputTotal === undefined) return null;

  const input = splitModalityCounts('input', 'input_image', inputTotal, inputDetails);
  if (input === null) return null;
  const output = splitModalityCounts('output', 'output_image', outputTotal, outputDetails);
  if (output === null) return null;

  return tokenUsage({ ...input, ...output });
};

export const telemetryModelIdentity = (
  candidate: { readonly upstream: UpstreamSnapshot; readonly model: UpstreamModel },
  usageModelKey?: string,
): TelemetryModelIdentity => ({
  model: candidate.model.id,
  upstream: candidate.upstream.id,
  modelKey: usageModelKey ?? candidate.model.upstreamModelId,
  pricing: candidate.model.pricing ?? null,
});

export interface UsageEntry {
  readonly modelIdentity: TelemetryModelIdentity;
  readonly billableUsage: BillableUsage | null;
  readonly measurement?: UsageMeasurement;
}

export const usageMeasurementFromEntry = (entry: UsageEntry): UsageMeasurement =>
  entry.measurement ?? tokenUsageMeasurement(tokenUsageFromBillableUsage(entry.billableUsage));

export const dumpTokenUsageFromEntry = (entry: UsageEntry): TokenUsage | null =>
  entry.measurement !== undefined
    ? entry.measurement.dumpTokenUsage
    : tokenUsageFromBillableUsage(entry.billableUsage);

export const recordUsage = async (
  repo: Pick<Repo, 'usage' | 'apiKeys'>,
  keyId: string,
  modelIdentity: TelemetryModelIdentity,
  quantities: UsageQuantities,
  pricingFacts: PricingRuntimeFacts,
): Promise<void> => {
  const priced = priceRequest(modelIdentity.pricing, pricingFacts);
  const metrics = usageMetrics(quantities, priced.rates);
  await Promise.all([
    repo.usage.record({
      keyId,
      model: modelIdentity.model,
      upstream: modelIdentity.upstream,
      modelKey: modelIdentity.modelKey,
      hour: currentHour(),
      pricingSelector: priced.selector,
      requests: 1,
      metrics,
    }),
    repo.apiKeys.setLastUsedAt(keyId, new Date().toISOString()),
  ]);
};

export const recordUsageEntry = async (
  repo: Pick<Repo, 'usage' | 'apiKeys'>,
  keyId: string,
  entry: UsageEntry,
): Promise<void> => {
  const measurement = usageMeasurementFromEntry(entry);
  await recordUsage(repo, keyId, entry.modelIdentity, measurement.quantities, measurement.pricingFacts);
};

// --- Inbound OpenAI Chat Completions & Responses usage normalization ---

const FLAT_CACHE_FIELDS = ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'cached_tokens'] as const;

export interface NormalizeOpenAIUsageOptions {
  readonly declaredExclusive: boolean;
  readonly identity: string;
  readonly warn: (message: string) => void;
}

// Normalizes inbound OpenAI Chat Completions usage chunks onto the OpenAI
// canonical wire shape before billing, translation, or client egress reads them:
// 1. Flat cache-read aliases (`prompt_cache_hit_tokens`, `cached_tokens`) ->
//    `prompt_tokens_details.cached_tokens` (DeepSeek, Moonshot/Kimi, Qwen).
//    https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts#L208-L211
// 2. Flat `reasoning_tokens` -> `completion_tokens_details.reasoning_tokens`
//    (observed on GitHub Copilot enterprise Gemini routes).
//    https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts#L175-L178
// 3. Exclusive cached-token fold -> OpenAI inclusive `prompt_tokens`.
//    https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049
// 4. Usage attached to a non-empty `choices` chunk -> dedicated `choices: []`
//    carrier chunk immediately following the stripped choice chunk.
//    https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/chat/completions/completions.ts#L2105-L2109
export const normalizeOpenAIChatCompletionsUsageObject = (
  usage: JsonObject,
  options: NormalizeOpenAIUsageOptions,
): JsonObject => {
  let next: JsonObject | null = null;
  const ensureMutable = (): JsonObject => (next ??= { ...usage });

  if (FLAT_CACHE_FIELDS.some(field => usage[field] !== undefined)) {
    const target = ensureMutable();
    const flatCached = readJsonNumber(usage.prompt_cache_hit_tokens) ?? readJsonNumber(usage.cached_tokens);
    for (const field of FLAT_CACHE_FIELDS) delete target[field];
    const existingDetails = asJsonObject(usage.prompt_tokens_details);
    if (flatCached != null && readJsonNumber(existingDetails?.cached_tokens) == null) {
      target.prompt_tokens_details = {
        ...(existingDetails ?? {}),
        cached_tokens: flatCached,
      };
    }
  }

  if (usage.reasoning_tokens !== undefined) {
    const target = ensureMutable();
    const flatReasoning = readJsonNumber(usage.reasoning_tokens);
    delete target.reasoning_tokens;
    const existingDetails = asJsonObject(usage.completion_tokens_details);
    if (flatReasoning != null && readJsonNumber(existingDetails?.reasoning_tokens) == null) {
      target.completion_tokens_details = {
        ...(existingDetails ?? {}),
        reasoning_tokens: flatReasoning,
      };
    }
  }

  const current = next ?? usage;
  const inputTokens = readJsonNumber(current.prompt_tokens);
  const outputTokens = readJsonNumber(current.completion_tokens);
  if (inputTokens != null && outputTokens != null) {
    const details = asJsonObject(current.prompt_tokens_details);
    const cacheRead = readJsonNumber(details?.cached_tokens) ?? 0;
    const cacheWrite = readJsonNumber(details?.cache_creation_input_tokens)
      ?? readJsonNumber(details?.cache_write_tokens)
      ?? 0;
    if (cacheRead !== 0 || cacheWrite !== 0) {
      const fold = shouldFoldExclusiveCacheTokens(
        options.declaredExclusive,
        {
          inputTokens,
          outputTokens,
          totalTokens: readJsonNumber(current.total_tokens) ?? undefined,
          cacheRead,
          cacheWrite,
        },
        options.identity,
        options.warn,
      );
      if (fold) {
        ensureMutable().prompt_tokens = inputTokens + cacheRead + cacheWrite;
      }
    }
  }

  return next ?? usage;
};

export const normalizeOpenAIChatCompletionsUsageEvent = (
  chunk: OpenAIChatCompletionsStreamEvent,
  options: NormalizeOpenAIUsageOptions,
): readonly OpenAIChatCompletionsStreamEvent[] => {
  const rawUsage = asJsonObject(chunk.usage);
  if (!rawUsage) return [chunk];

  const normalizedUsage = normalizeOpenAIChatCompletionsUsageObject(rawUsage, options);
  const typedUsage = normalizedUsage as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

  if (chunk.choices.length > 0) {
    const { usage: _stripped, ...withoutUsage } = chunk;
    return [withoutUsage, { ...withoutUsage, choices: [], usage: typedUsage }];
  }
  if (normalizedUsage !== rawUsage) {
    return [{ ...chunk, usage: typedUsage }];
  }
  return [chunk];
};

// Normalizes inbound OpenAI Responses usage onto OpenAI's canonical wire shape:
// 1. `input_tokens_details.cache_creation_input_tokens` -> `cache_write_tokens`.
//    https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts#L7266-L7271
//    https://github.com/QuantumNous/new-api/blob/04dfcbb7128982d78b63a2ecb15f6d20c7305f44/relaykit/dto/openai_response.go#L262-L280
// 2. Exclusive cached-token fold -> OpenAI inclusive `input_tokens`.
export const normalizeOpenAIResponsesUsageObject = (
  usage: JsonObject,
  options: NormalizeOpenAIUsageOptions,
): JsonObject => {
  let next: JsonObject | null = null;
  const ensureMutable = (): JsonObject => (next ??= { ...usage });

  const rawDetails = asJsonObject(usage.input_tokens_details);
  if (rawDetails?.cache_creation_input_tokens !== undefined) {
    const { cache_creation_input_tokens: aliasWrite, ...restDetails } = rawDetails;
    const nextDetails: JsonObject = { ...restDetails };
    const aliasCount = readJsonNumber(aliasWrite);
    if (aliasCount != null && readJsonNumber(restDetails.cache_write_tokens) == null) {
      nextDetails.cache_write_tokens = aliasCount;
    }
    ensureMutable().input_tokens_details = nextDetails;
  }

  const current = next ?? usage;
  const inputTokens = readJsonNumber(current.input_tokens);
  const outputTokens = readJsonNumber(current.output_tokens);
  if (inputTokens != null && outputTokens != null) {
    const details = asJsonObject(current.input_tokens_details);
    const cacheRead = readJsonNumber(details?.cached_tokens) ?? 0;
    const cacheWrite = readJsonNumber(details?.cache_write_tokens) ?? 0;
    if (cacheRead !== 0 || cacheWrite !== 0) {
      const fold = shouldFoldExclusiveCacheTokens(
        options.declaredExclusive,
        {
          inputTokens,
          outputTokens,
          totalTokens: readJsonNumber(current.total_tokens) ?? undefined,
          cacheRead,
          cacheWrite,
        },
        options.identity,
        options.warn,
      );
      if (fold) {
        ensureMutable().input_tokens = inputTokens + cacheRead + cacheWrite;
      }
    }
  }

  return next ?? usage;
};

export const normalizeOpenAIResponsesUsageEvent = (
  event: OpenAIResponsesStreamEventEx,
  options: NormalizeOpenAIUsageOptions,
): OpenAIResponsesStreamEventEx => {
  if (!('response' in event)) return event;
  const response = asJsonObject(event.response);
  const usage = asJsonObject(response?.usage);
  if (!response || !usage) return event;

  const nextUsage = normalizeOpenAIResponsesUsageObject(usage, options);
  if (nextUsage === usage) return event;
  const nextResponse: JsonObject = { ...response, usage: nextUsage };
  return { ...event, response: nextResponse } as unknown as OpenAIResponsesStreamEventEx;
};
