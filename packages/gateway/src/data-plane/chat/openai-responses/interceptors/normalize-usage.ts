// Normalizes inbound OpenAI Responses usage on every response-carrying event
// before billing, translation, or client egress reads it. Every event that
// carries a response resource repeats the whole resource, so normalization
// applies to each of them rather than to a single terminal frame.
//
// Two non-standard upstream wire shapes are repaired here:
//
// 1. `input_tokens_details.cache_creation_input_tokens` -> `cache_write_tokens`:
//    OpenAI's official Responses `ResponseUsage.InputTokensDetails` names
//    cache writes `cache_write_tokens`
//    (https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/resources/responses/responses.ts#L7266-L7271).
//    Anthropic-fronting and OpenAI-compatible gateways (e.g. new-api's shared
//    `InputTokenDetails` DTO, which carries `cache_creation_input_tokens`
//    alongside `cache_write_tokens` for explicit cache writes:
//    https://github.com/QuantumNous/new-api/blob/04dfcbb7128982d78b63a2ecb15f6d20c7305f44/relaykit/dto/openai_response.go#L262-L280)
//    can emit Anthropic's field name inside `input_tokens_details`. Moving it
//    onto `cache_write_tokens` (when `cache_write_tokens` is absent) and
//    dropping the alias keeps billing (`billableUsageFromOpenAIResponsesResult`)
//    and downstream translators reading one canonical key.
//
// 2. Exclusive cached-token accounting -> OpenAI inclusive `input_tokens`:
//    OpenAI counts cached tokens inside `input_tokens`
//    (https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049),
//    whereas Anthropic counts cache reads and cache writes outside
//    `input_tokens`
//    (https://platform.claude.com/docs/en/docs/build-with-claude/prompt-caching).
//    Gateways projecting Anthropic-shaped upstreams onto OpenAI Responses can
//    leak the exclusive convention across the wire (same defect class observed
//    in Portkey and Charm Hyper in Aug 2026 / #350; see
//    `../../openai-chat-completions/interceptors/normalize-usage.ts` and
//    `foldsExclusiveCacheTokens`). `foldsExclusiveCacheTokens` folds the cache
//    buckets back into `input_tokens` when `total_tokens` witnesses the
//    exclusive convention or `usage-exclusive-cached-tokens` is declared, and
//    leaves `total_tokens` untouched.

import type { OpenAIResponsesInterceptor } from './types.ts';
import { asJsonObject, type JsonObject, readJsonNumber } from '../../../../shared/json-helpers.ts';
import { foldsExclusiveCacheTokens } from '../../../shared/telemetry/usage.ts';
import { eventFrame } from '@floway-dev/protocols/common';
import type { OpenAIResponsesStreamEventEx } from '@floway-dev/protocols/openai-responses';

const normalizeUsageObject = (
  usage: JsonObject,
  declaredExclusive: boolean,
  identity: string,
): JsonObject => {
  let next: JsonObject | null = null;
  const ensureMutable = (): JsonObject => (next ??= { ...usage });

  // 1. Canonicalize cache_creation_input_tokens -> cache_write_tokens.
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

  // 2. Exclusive cached-token fold.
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

const rewriteInboundUsage = (
  event: OpenAIResponsesStreamEventEx,
  declaredExclusive: boolean,
  identity: string,
): OpenAIResponsesStreamEventEx => {
  if (!('response' in event)) return event;
  const response = asJsonObject(event.response);
  const usage = asJsonObject(response?.usage);
  if (!response || !usage) return event;

  const nextUsage = normalizeUsageObject(usage, declaredExclusive, identity);
  if (nextUsage === usage) return event;
  const nextResponse: JsonObject = { ...response, usage: nextUsage };
  return { ...event, response: nextResponse } as unknown as OpenAIResponsesStreamEventEx;
};

export const withUsageNormalized: OpenAIResponsesInterceptor = async (ctx, _gatewayCtx, run) => {
  // Runs only where the wire it speaks about is; a translated request
  // re-enters its target's chain, where its own normalizer owns that wire.
  if (ctx.targetApi !== 'openaiResponses') return await run();

  const model = ctx.candidate.model;
  const declaredExclusive = model.enabledFlags.has('usage-exclusive-cached-tokens');
  const identity = `${ctx.candidate.upstream.upstreamId}/${model.id}`;

  const result = await run();
  if (result.type !== 'events') return result;

  return {
    ...result,
    events: (async function* () {
      for await (const frame of result.events) {
        if (frame.type !== 'event') {
          yield frame;
          continue;
        }
        const event = rewriteInboundUsage(frame.event, declaredExclusive, identity);
        yield event === frame.event ? frame : eventFrame(event);
      }
    })(),
  };
};
