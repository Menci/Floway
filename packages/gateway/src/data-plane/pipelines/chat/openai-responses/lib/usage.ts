import { readJsonNumber } from '../../../../../shared/json-helpers.ts';
import {
  foldsExclusiveCacheTokens,
  tokenUsageFromBillableUsage,
} from '../../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { StreamCompletenessTracker } from '../../common/index.ts';
import {
  billableServiceTier,
  isJsonObject,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  openaiResponsesResultFromStreamEvent,
  type OpenAIResponsesCompactionResultEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

export type OpenAIResponsesUsage = NonNullable<OpenAIResponsesResultEx['usage']>;

type RawInputTokensDetails = NonNullable<OpenAIResponsesUsage['input_tokens_details']> & {
  readonly cache_creation_input_tokens?: unknown;
};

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

const billableUsageFromOpenAIResponsesEvent = (
  event: OpenAIResponsesStreamEventEx,
): BillableUsage | null => {
  const response = openaiResponsesResultFromStreamEvent(event);
  return response === null ? null : billableUsageFromOpenAIResponsesResult(response);
};

export const openaiResponsesUsageOptions: MeteringUsageOptions<'openaiResponses'> = {
  createStreamAccumulator: ctx => {
    let latestBillable: BillableUsage | undefined;
    return {
      observe: event => {
        const reported = billableUsageFromOpenAIResponsesEvent(event);
        if (reported !== null) latestBillable = reported;
      },
      finish: ({ completedNormally }) => {
        if (latestBillable !== undefined) {
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
};

export const openaiResponsesCompactUsageOptions: MeteringUsageOptions<'openaiResponsesCompact'> = {
  extractFromResult: (result, ctx) => {
    const billable = billableUsageFromOpenAIResponsesResult(result);
    if (billable === null) return [requestOnlyUsageEntry(ctx.identity)];
    return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(billable))];
  },
};

export const createOpenAIResponsesStreamCompletenessTracker = (): StreamCompletenessTracker<OpenAIResponsesStreamEventEx> => {
  let complete = false;
  return {
    observe: event => {
      if (isOpenAIResponsesTerminalEvent(event) || isOpenAIResponsesErrorEvent(event)) {
        complete = true;
      }
    },
    isComplete: () => complete,
  };
};

// Repairs two non-standard upstream wire shapes on inbound OpenAI Responses
// `usage` before billing, translation, or client egress reads it:
// 1. `input_tokens_details.cache_creation_input_tokens` -> `cache_write_tokens`
//    (https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts#L7266-L7271)
//    (https://github.com/QuantumNous/new-api/blob/04dfcbb7128982d78b63a2ecb15f6d20c7305f44/relaykit/dto/openai_response.go#L262-L280)
// 2. Exclusive cached-token accounting -> OpenAI inclusive `input_tokens`
//    (https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049)
//    (https://platform.claude.com/docs/en/docs/build-with-claude/prompt-caching)
const normalizeOpenAIResponsesUsageObject = (
  usage: OpenAIResponsesUsage,
  declaredExclusive: boolean,
  identity: string,
): OpenAIResponsesUsage => {
  let next: OpenAIResponsesUsage | null = null;

  const rawDetails = usage.input_tokens_details as RawInputTokensDetails | undefined;
  if (rawDetails?.cache_creation_input_tokens !== undefined) {
    const { cache_creation_input_tokens: aliasWrite, ...restDetails } = rawDetails;
    const aliasCount = readJsonNumber(aliasWrite);
    const nextDetails: NonNullable<OpenAIResponsesUsage['input_tokens_details']> = {
      ...restDetails,
      ...(aliasCount != null && readJsonNumber(restDetails.cache_write_tokens) == null
        ? { cache_write_tokens: aliasCount }
        : {}),
    };
    next = { ...usage, input_tokens_details: nextDetails };
  }

  const current = next ?? usage;
  const inputTokens = readJsonNumber(current.input_tokens);
  const outputTokens = readJsonNumber(current.output_tokens);
  if (inputTokens != null && outputTokens != null) {
    const details = current.input_tokens_details;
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
        next = { ...current, input_tokens: inputTokens + cacheRead + cacheWrite };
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
  if (!('response' in event) || event.response.usage == null) return event;
  const usage = event.response.usage;
  const nextUsage = normalizeOpenAIResponsesUsageObject(usage, declaredExclusive, identity);
  if (nextUsage === usage) return event;
  return { ...event, response: { ...event.response, usage: nextUsage } };
};

export const rewriteOpenAIResponsesCompactionUsage = (
  result: OpenAIResponsesCompactionResultEx,
  declaredExclusive: boolean,
  identity: string,
): OpenAIResponsesCompactionResultEx => {
  if (result.usage == null) return result;
  const nextUsage = normalizeOpenAIResponsesUsageObject(result.usage, declaredExclusive, identity);
  if (nextUsage === result.usage) return result;
  return { ...result, usage: nextUsage };
};
