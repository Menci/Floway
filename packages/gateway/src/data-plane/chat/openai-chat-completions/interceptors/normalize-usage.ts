// Normalizes inbound OpenAI Chat Completions usage chunks onto the OpenAI
// canonical wire shape before billing, translation, or client egress reads
// them.
//
// Each rule below repairs a specific non-standard upstream wire shape:
//
// 1. Flat cache-read counters -> `prompt_tokens_details.cached_tokens`:
//    OpenAI defines cached prompt tokens nested under
//    `usage.prompt_tokens_details.cached_tokens`
//    (https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts#L208-L211).
//    Two widely deployed OpenAI-compatible dialects emit cache reads at the
//    `usage` root instead:
//    - DeepSeek emits `prompt_cache_hit_tokens` alongside
//      `prompt_cache_miss_tokens` (`prompt_tokens = hit + miss`):
//      https://api-docs.deepseek.com/guides/kv_cache
//    - Moonshot / Kimi (and legacy Qwen Singapore endpoints) emit a flat
//      `cached_tokens` at the `usage` root, sometimes without populating
//      `prompt_tokens_details`:
//      https://platform.kimi.com/docs/api/chat
//      https://github.com/sernote/audit-prompt-caching/blob/7b6ae84195c3bc2f8620538aef5ee8691d9ef051/audit-prompt-caching/references/moonshot.md
//    When the canonical nested `prompt_tokens_details.cached_tokens` is
//    absent, we promote the flat count into it and strip the non-standard root
//    keys. If the upstream already populates the canonical nested field, the
//    nested value wins and the redundant root keys are still removed.
//
// 2. Flat `usage.reasoning_tokens` -> `completion_tokens_details.reasoning_tokens`:
//    OpenAI nests reasoning output tokens under
//    `usage.completion_tokens_details.reasoning_tokens`
//    (https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/completions.ts#L175-L178).
//    Live probe against GitHub Copilot enterprise (`api.enterprise.githubcopilot.com`,
//    2026-12-01) on `gemini-4-neon` (`POST /chat/completions`, both streaming
//    and non-streaming) observed `reasoning_tokens` placed directly at the
//    `usage` root alongside `completion_tokens` (e.g. `{"completion_tokens":45,
//    "prompt_tokens":96,"prompt_tokens_details":{"cached_tokens":0},
//    "total_tokens":141,"reasoning_tokens":26}`), with no
//    `completion_tokens_details` object at all. Moving it into
//    `completion_tokens_details.reasoning_tokens` lets native clients, OpenAI
//    Responses (`output_tokens_details.reasoning_tokens`), and Gemini
//    GenerateContent (`thoughtsTokenCount` + `candidatesTokenCount` split)
//    consume it through the standard path.
//
// 3. Exclusive cached-token accounting -> OpenAI inclusive `prompt_tokens`:
//    OpenAI states that `prompt_tokens` includes cached tokens: "Cached
//    tokens here are counted as a subset of input tokens, meaning input tokens
//    will include cached and uncached tokens"
//    (https://github.com/openai/openai-openapi/blob/d4fb706e6e05d4cc9f1b33ca59b6e4f3e8edd439/openapi.yaml#L51043-L51049).
//    Anthropic uses the opposite convention where `input_tokens` excludes
//    cache reads and cache writes
//    (https://platform.claude.com/docs/en/docs/build-with-claude/prompt-caching).
//    Gateways that front an Anthropic-shaped upstream and project it onto Chat
//    Completions can leak that exclusive convention across the wire:
//    - Portkey copies Anthropic's `input_tokens` directly to `prompt_tokens`
//      while summing all four buckets into `total_tokens`:
//      https://github.com/Portkey-AI/gateway/blob/669825cbe89ee51569918b8f78a9db486fd69dd4/src/providers/anthropic/chatComplete.ts#L612-L627
//    - Live capture against Charm Hyper on `kimi-k3` (recorded Aug 2026 in
//      #350) observed `prompt_tokens: 479, cached_tokens: 13312,
//      completion_tokens: 373, total_tokens: 14164` (`479 + 13312 + 373 =
//      14164`), where the cached prefix was subtracted out of `prompt_tokens`.
//    `foldsExclusiveCacheTokens` decides whether to fold the cache buckets
//    back into `prompt_tokens`, using `total_tokens` as a per-response witness
//    and falling back to the `usage-exclusive-cached-tokens` flag when totals
//    do not separate the two conventions. `total_tokens` is left untouched.
//
// 4. Usage attached to a non-empty `choices` chunk -> dedicated `choices: []`
//    carrier chunk:
//    The OpenAI Chat Completions streaming spec defines `stream_options.include_usage`
//    as emitting an additional final chunk before `data: [DONE]` whose `usage`
//    carries request totals and whose `choices` array is always empty
//    (https://github.com/openai/openai-node/blob/7423ac3e9351c46300cd094479cded5551a72eb4/src/resources/chat/completions/completions.ts#L2105-L2109).
//    Several OpenAI-compatible upstreams (including GitHub Copilot's
//    `gemini-4-neon`, observed in the 2026-12-01 probe above, as well as
//    multiple custom gateways) instead attach `usage` to the same chunk that
//    carries a choice delta or `finish_reason`. Stripping `usage` from that
//    chunk and re-emitting it on a synthesized `choices: []` carrier chunk
//    immediately after restores the spec shape for every downstream consumer.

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

  // 1. Flat cache-read aliases -> prompt_tokens_details.cached_tokens.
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
