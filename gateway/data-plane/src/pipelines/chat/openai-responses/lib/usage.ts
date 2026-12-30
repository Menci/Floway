import {
  foldsExclusiveCacheTokens,
  foldsExclusiveReasoningTokens,
  tokenUsageFromBillableUsage,
  type BillableUsage,
  type ReasoningTokensAccounting,
} from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { StreamCompletenessTracker } from '../../common/index.ts';
import { isJsonObject, readFiniteJsonNumber, requireNonNegativeSafeJsonInteger } from '@floway-dev/json-shared';
import { billableServiceTier } from '@floway-dev/pricing';
import { splitInclusiveInputTokens } from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesErrorEvent,
  isOpenAIResponsesTerminalEvent,
  openaiResponsesResultFromStreamEvent,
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
    const leftNum = readFiniteJsonNumber(leftValue);
    const rightNum = readFiniteJsonNumber(rightValue);
    if (leftNum !== undefined || rightNum !== undefined) {
      entries.push([
        key,
        (leftNum ?? 0) + (rightNum ?? 0),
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
  const leftTotalTokens = left.total_tokens == null
    ? undefined
    : requireNonNegativeSafeJsonInteger(left.total_tokens, 'OpenAI Responses usage.total_tokens');
  const rightTotalTokens = right.total_tokens == null
    ? undefined
    : requireNonNegativeSafeJsonInteger(right.total_tokens, 'OpenAI Responses usage.total_tokens');
  return {
    input_tokens: requireNonNegativeSafeJsonInteger(left.input_tokens, 'OpenAI Responses usage.input_tokens')
      + requireNonNegativeSafeJsonInteger(right.input_tokens, 'OpenAI Responses usage.input_tokens'),
    output_tokens: requireNonNegativeSafeJsonInteger(left.output_tokens, 'OpenAI Responses usage.output_tokens')
      + requireNonNegativeSafeJsonInteger(right.output_tokens, 'OpenAI Responses usage.output_tokens'),
    ...(leftTotalTokens !== undefined && rightTotalTokens !== undefined
      ? { total_tokens: leftTotalTokens + rightTotalTokens }
      : {}),
    ...(leftInput !== undefined || rightInput !== undefined
      ? {
          input_tokens_details: {
            ...sumTokenDetails(leftInput, rightInput),
            cached_tokens: (leftInput?.cached_tokens == null ? 0 : requireNonNegativeSafeJsonInteger(leftInput.cached_tokens, 'OpenAI Responses usage.input_tokens_details.cached_tokens'))
              + (rightInput?.cached_tokens == null ? 0 : requireNonNegativeSafeJsonInteger(rightInput.cached_tokens, 'OpenAI Responses usage.input_tokens_details.cached_tokens')),
          } as NonNullable<OpenAIResponsesUsage['input_tokens_details']>,
        }
      : {}),
    ...(leftOutput !== undefined || rightOutput !== undefined
      ? {
          output_tokens_details: {
            ...sumTokenDetails(leftOutput, rightOutput),
            reasoning_tokens: (leftOutput?.reasoning_tokens == null ? 0 : requireNonNegativeSafeJsonInteger(leftOutput.reasoning_tokens, 'OpenAI Responses usage.output_tokens_details.reasoning_tokens'))
              + (rightOutput?.reasoning_tokens == null ? 0 : requireNonNegativeSafeJsonInteger(rightOutput.reasoning_tokens, 'OpenAI Responses usage.output_tokens_details.reasoning_tokens')),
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
  const inputTokens = requireNonNegativeSafeJsonInteger(usage.input_tokens, 'OpenAI Responses usage.input_tokens');
  const outputTokens = requireNonNegativeSafeJsonInteger(usage.output_tokens, 'OpenAI Responses usage.output_tokens');
  const rawCached = usage.input_tokens_details?.cached_tokens;
  const cachedTokens = rawCached === undefined
    ? undefined
    : requireNonNegativeSafeJsonInteger(rawCached, 'OpenAI Responses usage.input_tokens_details.cached_tokens');
  const rawCacheWrite = usage.input_tokens_details?.cache_write_tokens;
  const cacheWrite = rawCacheWrite === undefined
    ? 0
    : requireNonNegativeSafeJsonInteger(rawCacheWrite, 'OpenAI Responses usage.input_tokens_details.cache_write_tokens');
  const { input, cacheRead } = splitInclusiveInputTokens(
    inputTokens,
    cachedTokens,
    cacheWrite,
  );
  const tier = billableServiceTier(response.service_tier);
  return {
    input,
    cacheRead,
    cacheWrite,
    // OpenAI Responses has no cache-write TTL split; every write bills at one rate.
    cacheWrite1h: 0,
    output: outputTokens,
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

// Repairs three non-standard upstream wire shapes on inbound OpenAI Responses
// `usage` before billing, translation, or client egress reads it:
// 1. `input_tokens_details.cache_creation_input_tokens` -> `cache_write_tokens`
//    (https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts#L7266-L7271)
//    (https://github.com/QuantumNous/new-api/blob/04dfcbb7128982d78b63a2ecb15f6d20c7305f44/relaykit/dto/openai_response.go#L262-L280)
// 2. Exclusive cached-token accounting -> OpenAI inclusive `input_tokens`
//    (https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049)
//    (https://platform.claude.com/docs/en/docs/build-with-claude/prompt-caching)
// 3. Exclusive reasoning-token accounting -> OpenAI inclusive `output_tokens`
const normalizeOpenAIResponsesUsageObject = (
  usage: OpenAIResponsesUsage,
  options: {
    readonly declaredExclusive: boolean;
    readonly reasoningAccounting: ReasoningTokensAccounting;
    readonly identity: string;
  },
): OpenAIResponsesUsage => {
  let next: OpenAIResponsesUsage | null = null;

  const rawDetails = usage.input_tokens_details as RawInputTokensDetails | undefined;
  if (rawDetails?.cache_creation_input_tokens !== undefined) {
    const { cache_creation_input_tokens: aliasWrite, ...restDetails } = rawDetails;
    const aliasCount = readFiniteJsonNumber(aliasWrite);
    const nextDetails: NonNullable<OpenAIResponsesUsage['input_tokens_details']> = {
      ...restDetails,
      ...(aliasCount !== undefined && readFiniteJsonNumber(restDetails.cache_write_tokens) === undefined
        ? { cache_write_tokens: aliasCount }
        : {}),
    };
    next = { ...usage, input_tokens_details: nextDetails };
  }

  const current = next ?? usage;
  const inputTokens = readFiniteJsonNumber(current.input_tokens);
  const outputTokens = readFiniteJsonNumber(current.output_tokens);
  const totalTokens = readFiniteJsonNumber(current.total_tokens);
  if (inputTokens !== undefined && outputTokens !== undefined) {
    let effectiveInputTokens = inputTokens;
    const details = current.input_tokens_details;
    const cacheRead = readFiniteJsonNumber(details?.cached_tokens) ?? 0;
    const cacheWrite = readFiniteJsonNumber(details?.cache_write_tokens) ?? 0;
    if (cacheRead !== 0 || cacheWrite !== 0) {
      const fold = foldsExclusiveCacheTokens(options.declaredExclusive, {
        inputTokens,
        outputTokens,
        totalTokens,
        cacheRead,
        cacheWrite,
      }, options.identity);
      if (fold) {
        effectiveInputTokens = inputTokens + cacheRead + cacheWrite;
        next = { ...(next ?? current), input_tokens: effectiveInputTokens };
      }
    }

    const reasoningTokens = readFiniteJsonNumber(current.output_tokens_details?.reasoning_tokens) ?? 0;
    if (reasoningTokens > 0) {
      const foldReasoning = foldsExclusiveReasoningTokens(options.reasoningAccounting, {
        inputTokens: effectiveInputTokens,
        outputTokens,
        totalTokens,
        reasoningTokens,
      }, options.identity);
      if (foldReasoning) {
        const foldedOutput = outputTokens + reasoningTokens;
        next = {
          ...(next ?? current),
          output_tokens: foldedOutput,
          ...(totalTokens !== undefined && totalTokens === effectiveInputTokens + outputTokens
            ? { total_tokens: effectiveInputTokens + foldedOutput }
            : {}),
        };
      }
    }
  }

  return next ?? usage;
};

export const rewriteOpenAIResponsesInboundUsageEvent = (
  event: OpenAIResponsesStreamEventEx,
  options: {
    readonly declaredExclusive: boolean;
    readonly reasoningAccounting?: ReasoningTokensAccounting;
    readonly identity: string;
  },
): OpenAIResponsesStreamEventEx => {
  if (!('response' in event) || event.response.usage == null) return event;
  const usage = event.response.usage;
  const nextUsage = normalizeOpenAIResponsesUsageObject(usage, {
    declaredExclusive: options.declaredExclusive,
    reasoningAccounting: options.reasoningAccounting ?? 'auto',
    identity: options.identity,
  });
  if (nextUsage === usage) return event;
  return { ...event, response: { ...event.response, usage: nextUsage } };
};
