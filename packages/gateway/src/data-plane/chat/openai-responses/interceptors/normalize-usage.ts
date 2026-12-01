// Normalizes inbound OpenAI Responses usage on every response-carrying event
// before billing, translation, or client egress reads it.
//
// Two upstream quirks are collapsed here:
//
// 1. `input_tokens_details.cache_creation_input_tokens` -> `cache_write_tokens`:
//    Compatible gateways that front Anthropic sometimes surface Anthropic's
//    field name inside `input_tokens_details`. Moving it onto OpenAI's
//    `cache_write_tokens` key keeps billing and downstream translators reading
//    one canonical name.
//
// 2. Exclusive cached-token accounting -> OpenAI inclusive `input_tokens`:
//    The OpenAI Responses counterpart of Chat Completions' exclusive-cache
//    fold. See `../../openai-chat-completions/interceptors/normalize-usage.ts`
//    and `foldsExclusiveCacheTokens` for the evidence and decision rule.
//    OpenAI Responses carries usage on `event.response.usage` and names the
//    buckets `input_tokens` / `input_tokens_details.{cached_tokens, cache_write_tokens}`.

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
