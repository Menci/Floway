import type {
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionItem,
  CanonicalOpenAIResponsesInputItem,
  OpenAIResponsesOutputItemEx,
  OpenAIResponsesRequestInputItem,
  OpenAIResponsesPromptCacheOptions,
  OpenAIResponsesPromptCacheRetention,
  OpenAIResponsesResultEx,
} from './index.ts';
import { finiteJsonNumberValue, isJsonObject, type JsonObject, nonNegativeJsonInteger } from '../common/json.ts';
import type { Result } from '@floway-dev/pipeline';

export interface OpenAIResponsesCompactPayloadEx {
  model: string;
  input?: string | OpenAIResponsesRequestInputItem[] | null;
  instructions?: string | null;
  previous_response_id?: string | null;
  prompt_cache_key?: string | null;
  prompt_cache_options?: OpenAIResponsesPromptCacheOptions | null;
  prompt_cache_retention?: OpenAIResponsesPromptCacheRetention | null;
  service_tier?: 'default' | 'auto' | 'flex' | 'priority' | 'scale' | (string & {}) | null;
  // Gateway-only: controls whether the compact response's output items + the
  // committed snapshot persist. Forwarded NEITHER to upstream nor to the
  // provider call body.
  store?: boolean | null;
}

export type CanonicalOpenAIResponsesCompactPayload = Omit<OpenAIResponsesCompactPayloadEx, 'input'> & {
  input: CanonicalOpenAIResponsesInputItem[];
};

// Project a (possibly-wider) ResponsesPayload-shaped object into the strict
// compact wire shape so generation-only fields cannot leak onto `/responses/compact`.
// `model` and `store` are caller-supplied at dispatch (`model` is the resolved
// upstream id; `store` is gateway-only).
export const toCompactPayloadShape = (
  payload: Omit<CanonicalOpenAIResponsesPayload, 'model'> | Omit<CanonicalOpenAIResponsesCompactPayload, 'model'>,
): Omit<CanonicalOpenAIResponsesCompactPayload, 'model' | 'store'> => ({
  input: payload.input,
  ...(payload.instructions !== undefined && { instructions: payload.instructions }),
  ...(payload.previous_response_id !== undefined && { previous_response_id: payload.previous_response_id }),
  ...(payload.prompt_cache_key !== undefined && { prompt_cache_key: payload.prompt_cache_key }),
  ...(payload.prompt_cache_options !== undefined && { prompt_cache_options: payload.prompt_cache_options }),
  ...(payload.prompt_cache_retention !== undefined && { prompt_cache_retention: payload.prompt_cache_retention }),
  ...(payload.service_tier !== undefined && { service_tier: payload.service_tier }),
});

export type OpenAIResponsesStoredItem = CanonicalOpenAIResponsesInputItem | OpenAIResponsesOutputItemEx;

// The `/responses/compact` wire body: `CompactResource` states none of the
// response-only fields a `ResponseResource` requires — no `status`, `model`,
// `error` or `incomplete_details`.
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/public/openapi/openapi.json#L3935-L4008
//
// This models what an upstream sends, so `created_at` and `usage` stay optional
// even though the schema requires them; presence on the client-facing body is
// `ClientOpenAIResponsesCompaction`'s guarantee.
export interface OpenAIResponsesCompactionResultEx {
  id: string;
  object: string;
  output: OpenAIResponsesStoredItem[];
  created_at?: number;
  usage?: OpenAIResponsesResultEx['usage'];
}

export const isOpenAIResponsesCompactionItem = (item: { type: string }): item is OpenAIResponsesCompactionItem =>
  item.type === 'compaction' || item.type === 'compaction_summary' || item.type === 'context_compaction';

const normalizeOptionalNumber = (value: unknown): unknown =>
  finiteJsonNumberValue(value) ?? value;

// Handle `usage` leniently so valid 200 compaction responses with omitted
// `total_tokens` or partial usage fields are not turned into 502; downstream
// usage accounting validates and degrades safely on metering anomalies.
const normalizeCompactionUsage = (usage: JsonObject): NonNullable<OpenAIResponsesCompactionResultEx['usage']> => {
  const { input_tokens_details: rawInput, output_tokens_details: rawOutput, ...usageRest } = usage;
  const normalized: Record<string, unknown> = { ...usageRest };
  const inputTokens = nonNegativeJsonInteger(usage.input_tokens);
  const outputTokens = nonNegativeJsonInteger(usage.output_tokens);
  const totalTokens = nonNegativeJsonInteger(usage.total_tokens);

  if ('input_tokens' in usage) normalized.input_tokens = inputTokens ?? normalizeOptionalNumber(usage.input_tokens);
  if ('output_tokens' in usage) normalized.output_tokens = outputTokens ?? normalizeOptionalNumber(usage.output_tokens);
  if (totalTokens !== undefined) {
    normalized.total_tokens = totalTokens;
  } else if (usage.total_tokens == null && inputTokens !== undefined && outputTokens !== undefined) {
    const sum = inputTokens + outputTokens;
    if (Number.isSafeInteger(sum)) normalized.total_tokens = sum;
  } else if ('total_tokens' in usage) {
    normalized.total_tokens = normalizeOptionalNumber(usage.total_tokens);
  }

  if (isJsonObject(rawInput)) {
    const { cached_tokens: rawCached, cache_write_tokens: rawCacheWrite, ...inputRest } = rawInput;
    const cachedTokens = rawCached == null ? 0 : (nonNegativeJsonInteger(rawCached) ?? normalizeOptionalNumber(rawCached));
    const cacheWriteTokens = rawCacheWrite == null ? undefined : (nonNegativeJsonInteger(rawCacheWrite) ?? normalizeOptionalNumber(rawCacheWrite));
    normalized.input_tokens_details = {
      ...inputRest,
      cached_tokens: cachedTokens,
      ...(cacheWriteTokens !== undefined && { cache_write_tokens: cacheWriteTokens }),
    };
  }

  if (isJsonObject(rawOutput)) {
    const { reasoning_tokens: rawReasoning, ...outputRest } = rawOutput;
    const reasoningTokens = rawReasoning == null ? 0 : (nonNegativeJsonInteger(rawReasoning) ?? normalizeOptionalNumber(rawReasoning));
    normalized.output_tokens_details = {
      ...outputRest,
      reasoning_tokens: reasoningTokens,
    };
  }

  return normalized as unknown as NonNullable<OpenAIResponsesCompactionResultEx['usage']>;
};

const normalizeCompactionResult = (body: unknown): OpenAIResponsesCompactionResultEx | undefined => {
  if (!isJsonObject(body) || typeof body.id !== 'string' || typeof body.object !== 'string'
    || !Array.isArray(body.output) || !body.output.every(item => isJsonObject(item) && typeof item.type === 'string')) return undefined;
  const { created_at: rawCreatedAt, usage: rawUsage, ...rest } = body;
  const createdAt = rawCreatedAt == null ? undefined : finiteJsonNumberValue(rawCreatedAt);
  if (rawCreatedAt != null && createdAt === undefined) return undefined;
  const usage = rawUsage == null
    ? rawUsage
    : isJsonObject(rawUsage)
      ? normalizeCompactionUsage(rawUsage)
      : undefined;
  if (rawUsage != null && usage === undefined) return undefined;
  return {
    ...rest,
    id: body.id,
    object: body.object,
    output: body.output as OpenAIResponsesStoredItem[],
    ...(createdAt !== undefined && { created_at: createdAt }),
    ...(usage !== undefined && { usage }),
  };
};

export const decodeOpenAIResponsesCompactionResult = (body: unknown): Result<OpenAIResponsesCompactionResultEx, Error> => {
  const value = normalizeCompactionResult(body);
  return value === undefined
    ? { ok: false, error: new Error('Invalid OpenAI Responses compaction result envelope, output items or usage') }
    : { ok: true, value };
};
