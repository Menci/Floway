// Normalizes inbound OpenAI Chat Completions usage chunks onto the OpenAI
// canonical wire shape before billing, translation, or client egress reads
// them.
//
// Four upstream quirks are collapsed here in one pass:
//
// 1. Flat vendor cache-hit fields -> `prompt_tokens_details.cached_tokens`:
//    - DeepSeek emits `prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`
//      at the usage root (https://api-docs.deepseek.com/guides/kv_cache).
//    - Moonshot / Kimi emits a flat `cached_tokens` at the usage root
//      (https://platform.kimi.com/docs/api/chat).
//    When the canonical nested field is absent, the flat count is moved into
//    `prompt_tokens_details.cached_tokens` and the flat vendor keys are
//    removed.
//
// 2. Flat reasoning token count -> `completion_tokens_details.reasoning_tokens`:
//    - GitHub Copilot's Gemini routes (e.g. `gemini-4-neon`) emit
//      `usage.reasoning_tokens` at the usage root instead of under
//      `completion_tokens_details`. Moving it under
//      `completion_tokens_details.reasoning_tokens` lets every downstream
//      consumer (native clients, OpenAI Responses, Gemini GenerateContent) read
//      it through the standard OpenAI path.
//
// 3. Exclusive cached-token accounting -> OpenAI inclusive `prompt_tokens`:
//    OpenAI counts cached tokens inside `prompt_tokens`
//    (https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049),
//    while Anthropic-fronted gateways (e.g. Portkey, Charm Hyper) can report
//    the cache buckets alongside `prompt_tokens` while summing all buckets in
//    `total_tokens`
//    (https://github.com/Portkey-AI/gateway/blob/669825cbe89ee51569918b8f78a9db486fd69dd4/src/providers/anthropic/chatComplete.ts#L612-L627).
//    `foldsExclusiveCacheTokens` decides whether to fold them back in, using
//    `total_tokens` when it witnesses a convention and
//    `usage-exclusive-cached-tokens` otherwise.
//
// 4. Spec-compliant usage carrier chunk:
//    The OpenAI spec puts final `usage` on a `choices: []` carrier chunk
//    (https://platform.openai.com/docs/api-reference/chat-streaming). Some
//    upstreams attach `usage` to the same chunk that carries a choice delta or
//    `finish_reason`. Stripping `usage` from that chunk and emitting a
//    synthesized `choices: []` carrier immediately after gives every
//    downstream consumer a single shape.

import type { OpenAIChatCompletionsInterceptor } from './types.ts';
import { asJsonObject, type JsonObject, readJsonNumber } from '../../../../shared/json-helpers.ts';
import { foldsExclusiveCacheTokens } from '../../../shared/telemetry/usage.ts';
import { eventFrame } from '@floway-dev/protocols/common';
import type { OpenAIChatCompletionsStreamEvent } from '@floway-dev/protocols/openai-chat-completions';

const FLAT_CACHE_FIELDS = ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'cached_tokens'] as const;

const normalizeUsageObject = (
  usage: JsonObject,
  options: { readonly isNativeTarget: boolean; readonly declaredExclusive: boolean; readonly identity: string },
): JsonObject => {
  let next: JsonObject | null = null;
  const ensureMutable = (): JsonObject => (next ??= { ...usage });

  // 1. Flat vendor cache-read aliases -> prompt_tokens_details.cached_tokens.
  const hasFlatCacheField = FLAT_CACHE_FIELDS.some(field => usage[field] !== undefined);
  if (hasFlatCacheField) {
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

  // 2. Flat reasoning_tokens -> completion_tokens_details.reasoning_tokens.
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

  // 3. Exclusive cached-token fold (only on native OpenAI Chat Completions targets:
  // translated streams are already emitted in OpenAI's inclusive convention, and
  // the upstream flag describes the upstream's wire, not a translated projection).
  const current = next ?? usage;
  if (options.isNativeTarget) {
    const inputTokens = readJsonNumber(current.prompt_tokens);
    const outputTokens = readJsonNumber(current.completion_tokens);
    if (inputTokens != null && outputTokens != null) {
      const details = asJsonObject(current.prompt_tokens_details);
      const cacheRead = readJsonNumber(details?.cached_tokens) ?? 0;
      const cacheWrite = readJsonNumber(details?.cache_creation_input_tokens) ?? readJsonNumber(details?.cache_write_tokens) ?? 0;
      if (cacheRead !== 0 || cacheWrite !== 0) {
        const fold = foldsExclusiveCacheTokens(options.declaredExclusive, {
          inputTokens,
          outputTokens,
          totalTokens: readJsonNumber(current.total_tokens) ?? undefined,
          cacheRead,
          cacheWrite,
        }, options.identity);
        if (fold) {
          ensureMutable().prompt_tokens = inputTokens + cacheRead + cacheWrite;
        }
      }
    }
  }

  return next ?? usage;
};

export const withUsageNormalized: OpenAIChatCompletionsInterceptor = async (ctx, _gatewayCtx, run) => {
  const isNativeTarget = ctx.targetApi === 'openaiChatCompletions';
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

        const chunk = frame.event;
        const rawUsage = asJsonObject(chunk.usage);
        if (!rawUsage) {
          yield frame;
          continue;
        }

        const normalizedUsage = normalizeUsageObject(rawUsage, { isNativeTarget, declaredExclusive, identity });
        const typedUsage = normalizedUsage as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

        if (chunk.choices.length > 0) {
          const { usage: _stripped, ...withoutUsage } = chunk;
          yield eventFrame(withoutUsage);
          yield eventFrame({ ...withoutUsage, choices: [], usage: typedUsage });
        } else if (normalizedUsage !== rawUsage) {
          yield eventFrame({ ...chunk, usage: typedUsage });
        } else {
          yield frame;
        }
      }
    })(),
  };
};
