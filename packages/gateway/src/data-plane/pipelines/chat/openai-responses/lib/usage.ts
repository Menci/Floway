import { asJsonObject, type JsonObject, readJsonNumber } from '../../../../../shared/json-helpers.ts';
import { foldsExclusiveCacheTokens } from '../../../../shared/telemetry/usage.ts';
import {
  billableServiceTier,
  isJsonObject,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';
import {
  openaiResponsesResultFromStreamEvent,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

export type OpenAIResponsesUsage = NonNullable<OpenAIResponsesResultEx['usage']>;

const sumTokenDetails = (
  left: Record<string, unknown> | undefined,
  right: Record<string, unknown> | undefined,
): Record<string, unknown> => {
  const entries: [string, unknown][] = [];
  const keys = new Set([
    ...(left === undefined ? [] : Object.keys(left)),
    ...(right === undefined ? [] : Object.keys(right)),
  ]);
  for (const key of keys) {
    const leftValue = left?.[key];
    const rightValue = right?.[key];
    if (typeof leftValue === 'number' || typeof rightValue === 'number') {
      entries.push([
        key,
        (typeof leftValue === 'number' ? leftValue : 0) + (typeof rightValue === 'number' ? rightValue : 0),
      ]);
    } else if (isJsonObject(leftValue) || isJsonObject(rightValue)) {
      entries.push([
        key,
        sumTokenDetails(
          isJsonObject(leftValue) ? leftValue : undefined,
          isJsonObject(rightValue) ? rightValue : undefined,
        ),
      ]);
    }
  }
  return Object.fromEntries(entries);
};

// Combines wire `usage` across stitched OpenAI Responses turns (hosted-tool
// loops, compaction fallback, and compaction decryption replays). Single-turn
// reports pass through verbatim; multi-turn sums accumulate top-level counts
// and every numeric or nested token-count breakdown inside
// `input_tokens_details` and `output_tokens_details`.
export const sumOpenAIResponsesUsage = (
  left: OpenAIResponsesUsage | null | undefined,
  right: OpenAIResponsesUsage | null | undefined,
): OpenAIResponsesUsage | undefined => {
  if (left == null) return right ?? undefined;
  if (right == null) return left;
  const leftInput = left.input_tokens_details ?? undefined;
  const rightInput = right.input_tokens_details ?? undefined;
  const leftOutput = left.output_tokens_details ?? undefined;
  const rightOutput = right.output_tokens_details ?? undefined;
  return {
    input_tokens: left.input_tokens + right.input_tokens,
    output_tokens: left.output_tokens + right.output_tokens,
    total_tokens: left.total_tokens + right.total_tokens,
    ...(leftInput !== undefined || rightInput !== undefined
      ? {
          input_tokens_details: {
            cached_tokens: (leftInput?.cached_tokens ?? 0) + (rightInput?.cached_tokens ?? 0),
            ...sumTokenDetails(leftInput, rightInput),
          } as NonNullable<OpenAIResponsesUsage['input_tokens_details']>,
        }
      : {}),
    ...(leftOutput !== undefined || rightOutput !== undefined
      ? {
          output_tokens_details: {
            reasoning_tokens: (leftOutput?.reasoning_tokens ?? 0) + (rightOutput?.reasoning_tokens ?? 0),
            ...sumTokenDetails(leftOutput, rightOutput),
          } as NonNullable<OpenAIResponsesUsage['output_tokens_details']>,
        }
      : {}),
  };
};

// `service_tier` reports the tier actually served and therefore selects the
// matching pricing entry rather than the tier originally requested.
// https://developers.openai.com/api/docs/guides/priority-processing
export const billableUsageFromOpenAIResponsesResult = (
  response: {
    readonly usage?: OpenAIResponsesResultEx['usage'];
    readonly service_tier?: OpenAIResponsesResultEx['service_tier'];
  },
): BillableUsage | null => {
  const usage = response.usage;
  if (!usage) return null;
  const cacheWrite = usage.input_tokens_details?.cache_write_tokens ?? 0;
  const { input, cacheRead } = splitInclusiveInputTokens(
    usage.input_tokens,
    usage.input_tokens_details?.cached_tokens,
    cacheWrite,
  );
  const tier = billableServiceTier(response.service_tier);
  return {
    input,
    cacheRead,
    cacheWrite,
    // OpenAI Responses has no cache-write TTL split; every write bills at one rate.
    cacheWrite1h: 0,
    output: usage.output_tokens,
    ...(tier !== null ? { tier } : {}),
  };
};

export const billableUsageFromOpenAIResponsesEvent = (
  event: OpenAIResponsesStreamEventEx,
): BillableUsage | null => {
  const response = openaiResponsesResultFromStreamEvent(event);
  return response === null ? null : billableUsageFromOpenAIResponsesResult(response);
};

// Repairs two non-standard upstream wire shapes on inbound OpenAI Responses
// `usage` before billing, translation, or client egress reads it:
// 1. `input_tokens_details.cache_creation_input_tokens` -> `cache_write_tokens`
//    (https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts#L7266-L7271)
//    (https://github.com/QuantumNous/new-api/blob/04dfcbb7128982d78b63a2ecb15f6d20c7305f44/relaykit/dto/openai_response.go#L262-L280)
// 2. Exclusive cached-token accounting -> OpenAI inclusive `input_tokens`
//    (https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049)
//    (https://platform.claude.com/docs/en/docs/build-with-claude/prompt-caching)
export const normalizeOpenAIResponsesUsageObject = (
  usage: JsonObject,
  declaredExclusive: boolean,
  identity: string,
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
      const fold = foldsExclusiveCacheTokens(declaredExclusive, {
        inputTokens,
        outputTokens,
        totalTokens: readJsonNumber(current.total_tokens) ?? undefined,
        cacheRead,
        cacheWrite,
      }, identity);
      if (fold) {
        ensureMutable().input_tokens = inputTokens + cacheRead + cacheWrite;
      }
    }
  }

  return next ?? usage;
};

export const rewriteOpenAIResponsesInboundUsageEvent = (
  event: OpenAIResponsesStreamEventEx,
  declaredExclusive: boolean,
  identity: string,
): OpenAIResponsesStreamEventEx => {
  if (!('response' in event)) return event;
  const response = asJsonObject(event.response);
  const usage = asJsonObject(response?.usage);
  if (!response || !usage) return event;

  const nextUsage = normalizeOpenAIResponsesUsageObject(usage, declaredExclusive, identity);
  if (nextUsage === usage) return event;
  const nextResponse: JsonObject = { ...response, usage: nextUsage };
  return { ...event, response: nextResponse } as unknown as OpenAIResponsesStreamEventEx;
};

export const rewriteOpenAIResponsesCompactionUsage = (
  result: OpenAIResponsesCompactionResultEx,
  declaredExclusive: boolean,
  identity: string,
): OpenAIResponsesCompactionResultEx => {
  const usage = asJsonObject(result.usage);
  if (!usage) return result;
  const nextUsage = normalizeOpenAIResponsesUsageObject(usage, declaredExclusive, identity);
  if (nextUsage === usage) return result;
  return {
    ...result,
    usage: nextUsage as unknown as OpenAIResponsesCompactionResultEx['usage'],
  };
};
