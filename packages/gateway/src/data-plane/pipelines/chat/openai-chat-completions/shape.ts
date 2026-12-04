import { isEncryptedReasoningDetail } from './affinity-egress.ts';
import { openaiChatCompletionsFacts } from './encode-http.ts';
import { asJsonObject, type JsonObject, readJsonNumber } from '../../../../shared/json-helpers.ts';
import {
  foldsExclusiveCacheTokens,
  tokenUsageFromBillableUsage,
} from '../../../shared/telemetry/usage.ts';
import {
  createComputeUsageStage,
  requestOnlyUsageEntry,
  usageEntryFromTokenUsage,
} from '../../common/index.ts';
import {
  applyRulesToOpenAIChatCompletions,
  chatTargetPicker,
  defineAffinityRequest,
  isIncompatibleAffinityProjection,
  projectOptionalAffinityBlob,
  type AffinityCodec,
  type AffinityRequestAnalysis,
  type DecodedAffinityBlob,
} from '../common/index.ts';
import {
  ok,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  billableServiceTier,
  splitInclusiveInputTokens,
  type BillableUsage,
} from '@floway-dev/protocols/common';
import {
  isOpenAIChatCompletionsErrorEvent,
  type OpenAIChatCompletionsAssistantDeltaEx,
  type OpenAIChatCompletionsAssistantMessageEx,
  type OpenAIChatCompletionsMessage,
  type OpenAIChatCompletionsPayload,
  type OpenAIChatCompletionsPayloadEx,
  type OpenAIChatCompletionsReasoningItemEx,
  type OpenAIChatCompletionsStreamEvent,
  type OpenAIChatCompletionsStreamEventEx,
  type OpenAIChatCompletionsUsageEx,
} from '@floway-dev/protocols/openai-chat-completions';
import {
  hasFlag,
  type FlagId,
  type UpstreamStreamError,
} from '@floway-dev/upstream';

export const openaiChatCompletionsTarget = chatTargetPicker([
  'openaiChatCompletions',
  'anthropicMessages',
  'openaiResponses',
  'geminiGenerateContent',
]);

// ── Affinity ingress ──────────────────────────────────────────────────────────

const REASONING_FIELDS = [
  'reasoning_text',
  'reasoning_content',
  'reasoning',
  'reasoning_details',
  'reasoning_items',
  'thinking_blocks',
] as const;

export const analyzeOpenAIChatCompletionsAffinity = async (
  payload: OpenAIChatCompletionsPayloadEx,
  codec: AffinityCodec,
): Promise<AffinityRequestAnalysis<OpenAIChatCompletionsPayloadEx>> => {
  const locations: Array<{
    readonly index: number;
    readonly opaque: DecodedAffinityBlob | undefined;
    readonly details: Map<number, DecodedAffinityBlob>;
  }> = [];

  for (const [index, message] of payload.messages.entries()) {
    if (message.role !== 'assistant') continue;
    const extensions = message as OpenAIChatCompletionsAssistantMessageEx;
    const opaque = typeof extensions.reasoning_opaque === 'string'
      ? await codec.unwrap(extensions.reasoning_opaque, 'openai-chat-completions.reasoning_opaque')
      : undefined;
    const details = new Map<number, DecodedAffinityBlob>();
    if (Array.isArray(extensions.reasoning_details)) {
      for (const [detailIndex, detail] of extensions.reasoning_details.entries()) {
        if (!isEncryptedReasoningDetail(detail)) continue;
        details.set(
          detailIndex,
          await codec.unwrap(detail.data, 'openai-chat-completions.reasoning_details.reasoning.encrypted.data'),
        );
      }
    }
    if (opaque !== undefined || details.size > 0) locations.push({ index, opaque, details });
  }

  if (locations.length === 0) {
    return defineAffinityRequest([], () => ({
      kind: 'accepted',
      degrades: false,
      preferred: true,
      materialize: () => payload,
    }));
  }

  return defineAffinityRequest([], candidate => {
    const messages = locations.map(({ index, opaque, details }) => {
      const opaqueProjection = opaque === undefined ? undefined : projectOptionalAffinityBlob(opaque, candidate);
      const detailProjections = new Map(
        [...details].map(([detailIndex, blob]) => [detailIndex, projectOptionalAffinityBlob(blob, candidate)]),
      );
      const projections = [...detailProjections.values()];
      if (opaqueProjection !== undefined) projections.push(opaqueProjection);
      const dropsReasoning = projections.some(isIncompatibleAffinityProjection);
      const message = payload.messages[index] as OpenAIChatCompletionsAssistantMessageEx;
      const hasReasoning = REASONING_FIELDS.some(field => {
        const value = message[field];
        return value != null && value !== '' && (!Array.isArray(value) || value.length > 0);
      });
      return {
        index,
        opaqueProjection,
        detailProjections,
        dropsReasoning,
        degrades: (dropsReasoning && hasReasoning)
          || projections.some(projection => projection.kind === 'remove' && projection.degrades),
        preferred: projections.every(projection => projection.preferred),
      };
    });
    const messagePlan = new Map(messages.map(entry => [entry.index, entry]));

    return {
      kind: 'accepted',
      degrades: messages.some(message => message.degrades),
      preferred: messages.every(message => message.preferred),
      materialize: () => {
        const nextMessages = payload.messages.map((message, index): OpenAIChatCompletionsMessage => {
          const plan = messagePlan.get(index);
          if (plan === undefined) return message;
          const assistant = message as OpenAIChatCompletionsAssistantMessageEx;

          if (plan.dropsReasoning) {
            const cleaned: Record<string, unknown> = { ...assistant };
            delete cleaned.reasoning_opaque;
            for (const field of REASONING_FIELDS) delete cleaned[field];
            return cleaned as unknown as OpenAIChatCompletionsMessage;
          }

          let next: Record<string, unknown> = { ...assistant };
          if (plan.opaqueProjection?.kind === 'preserve') {
            next.reasoning_opaque = plan.opaqueProjection.value;
          } else if (plan.opaqueProjection?.kind === 'remove') {
            delete next.reasoning_opaque;
          }

          if (plan.detailProjections.size > 0) {
            if (!Array.isArray(assistant.reasoning_details)) {
              throw new Error('OpenAI Chat Completions affinity expected reasoning details');
            }
            const reasoningDetails = assistant.reasoning_details.flatMap((detail, detailIndex) => {
              const projection = plan.detailProjections.get(detailIndex);
              if (projection === undefined) return [detail];
              if (projection.kind === 'remove') return [];
              if (!isEncryptedReasoningDetail(detail)) {
                throw new Error(`Recorded encrypted reasoning detail is missing at index ${detailIndex}`);
              }
              return [{ ...detail, data: projection.value }];
            });
            if (reasoningDetails.length === 0) {
              const { reasoning_details: _removed, ...rest } = next;
              next = rest;
            } else {
              next.reasoning_details = reasoningDetails;
            }
          }

          return next as unknown as OpenAIChatCompletionsMessage;
        });

        return { ...payload, messages: nextMessages };
      },
    };
  });
};

// ── Body request shaping (shared by native and translated requests) ───────────

const hasForcedToolChoice = (payload: OpenAIChatCompletionsPayloadEx): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

export const shapeOpenAIChatCompletionsBodyPayload = (
  sourcePayload: OpenAIChatCompletionsPayloadEx,
  modelId: string,
  flags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  // Always enable `stream_options.include_usage: true` upstream so billing and
  // non-streaming reassembly receive usage frames; `encode-http` strips the
  // usage-only chunk if the client did not request it.
  // https://platform.openai.com/docs/api-reference/chat/create
  let next: OpenAIChatCompletionsPayloadEx = {
    ...sourcePayload,
    model: modelId,
    stream_options: sourcePayload.stream_options
      ? { ...sourcePayload.stream_options, include_usage: true }
      : { include_usage: true },
  };

  if (hasFlag(flags, 'disable-reasoning-on-forced-tool-choice') && hasForcedToolChoice(next)) {
    next = { ...next, reasoning_effort: 'none' };
  }

  if (hasFlag(flags, 'empty-tools-tool-choice-none') && Array.isArray(next.tools) && next.tools.length === 0) {
    next = { ...next, tool_choice: 'none' };
  }

  if (hasFlag(flags, 'strip-prompt-cache-key') && next.prompt_cache_key !== undefined) {
    const { prompt_cache_key: _stripped, ...rest } = next;
    next = rest;
  }

  return next;
};

export const openaiChatCompletionsShapeBodyStage = openaiChatCompletionsFacts.defineStage({
  name: 'openai-chat-completions:shape-body',
  through: {
    request: {
      needs: {
        model: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const shaped = shapeOpenAIChatCompletionsBodyPayload(
      facts.payload,
      facts.model.id,
      facts.model.enabledFlags,
    );
    return await scope.next({ ...facts, payload: shaped });
  },
});

// ── Egress role compatibility & vendor dialect normalizers ────────────────────

export const applyOpenAIChatRoleCompatibility = (
  payload: OpenAIChatCompletionsPayloadEx,
  flags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  const rewriteSystemToDeveloper = hasFlag(flags, 'rewrite-system-to-developer');
  const rewriteDeveloperToSystem = hasFlag(flags, 'rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = hasFlag(flags, 'rewrite-mid-conv-system-to-user');
  if (!rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) return payload;

  let crossedLeadingSystemRun = false;
  return {
    ...payload,
    messages: payload.messages.map(message => {
      let mapped: OpenAIChatCompletionsMessage = message;
      if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
      if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
      if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
      if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
        mapped = { ...mapped, role: 'user' };
      }
      return mapped;
    }),
  };
};

// DeepSeek normalizer:
// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
// https://api-docs.deepseek.com/quick_start/agent_integrations/oh_my_pi
const synthesizeReasoningFromItems = (
  items: OpenAIChatCompletionsReasoningItemEx[] | null | undefined,
): string | undefined => {
  if (!items?.length) return undefined;
  const parts = items.flatMap(item => item.summary?.map(summary => summary.text) ?? []);
  return parts.length > 0 ? parts.join('') : undefined;
};

const rewriteDeepSeekOutboundMessage = (message: OpenAIChatCompletionsMessage): OpenAIChatCompletionsMessage => {
  if (message.role !== 'assistant') return message;
  const { reasoning_text, reasoning_opaque: _opaque, reasoning_items, ...rest } = message as OpenAIChatCompletionsAssistantMessageEx;
  const text = typeof reasoning_text === 'string'
    ? reasoning_text
    : synthesizeReasoningFromItems(reasoning_items as OpenAIChatCompletionsReasoningItemEx[] | null | undefined);
  if (text === undefined) return rest as OpenAIChatCompletionsMessage;
  return { ...rest, reasoning_content: text } as OpenAIChatCompletionsMessage;
};

export const normalizeVendorDeepSeekOutbound = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  let next = payload;
  if (next.reasoning_effort === 'none') {
    const { reasoning_effort: _stripped, ...rest } = next;
    next = { ...rest, thinking: { type: 'disabled' as const } } as OpenAIChatCompletionsPayloadEx;
  }
  if (next.response_format?.type === 'json_schema') {
    next = { ...next, response_format: { type: 'json_object' } };
  }
  return {
    ...next,
    messages: next.messages.map(rewriteDeepSeekOutboundMessage),
  };
};

const rewriteDeepSeekInboundDeltas = (
  chunk: OpenAIChatCompletionsStreamEvent,
): OpenAIChatCompletionsStreamEvent => {
  let changed = false;
  const choices = chunk.choices.map(choice => {
    const delta = choice.delta as OpenAIChatCompletionsAssistantDeltaEx;
    if (typeof delta.reasoning_content !== 'string') return choice;
    const { reasoning_content, ...rest } = delta;
    changed = true;
    return {
      ...choice,
      delta: {
        ...rest,
        ...(delta.reasoning_text === undefined ? { reasoning_text: reasoning_content } : {}),
      },
    };
  });
  return changed ? { ...chunk, choices } : chunk;
};

// Qwen normalizer:
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const normalizeVendorQwenOutbound = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  if (payload.reasoning_effort !== 'none') return payload;
  const { reasoning_effort: _stripped, ...rest } = payload;
  return { ...rest, enable_thinking: false } as OpenAIChatCompletionsPayloadEx;
};

// Mistral normalizer (pydantic `extra=forbid`):
// https://docs.mistral.ai/api/#tag/chat/operation/chat_completion_v1_chat_completions_post
// https://github.com/mistralai/client-python/blob/d3da3bd3c63d0502449e1e765bc2d3c16d0d2f1d/src/mistralai/client/models/chatcompletionrequest.py
const MISTRAL_REQUEST_FIELDS = new Set([
  'model', 'messages', 'temperature', 'top_p', 'max_tokens', 'stream', 'stop', 'random_seed',
  'response_format', 'tools', 'tool_choice', 'presence_penalty', 'frequency_penalty', 'min_tokens',
  'repetition_penalty', 'top_k', 'logprobs', 'top_logprobs', 'prompt_logprobs', 'top_prompt_logprobs', 'n',
  'prediction', 'parallel_tool_calls', 'reasoning_effort', 'prompt_mode', 'guardrails', 'prompt_cache_key',
  'service_tier', 'safe_prompt',
]);
const MISTRAL_STREAM_OPTIONS_FIELDS = new Set(['include_usage']);
const MISTRAL_MESSAGE_FIELDS_BY_ROLE: Record<string, ReadonlySet<string>> = {
  system: new Set(['role', 'content']),
  user: new Set(['role', 'content']),
  assistant: new Set(['role', 'content', 'tool_calls', 'prefix']),
  tool: new Set(['role', 'content', 'tool_call_id', 'name']),
};
const MISTRAL_TOOL_CALL_FIELDS = new Set(['id', 'type', 'function', 'index']);
const MISTRAL_FUNCTION_CALL_FIELDS = new Set(['name', 'arguments']);
const MISTRAL_TOOL_FIELDS = new Set(['type', 'function']);
const MISTRAL_FUNCTION_FIELDS = new Set(['name', 'description', 'parameters', 'strict']);

type Dict = Record<string, unknown>;
const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const pickAllowed = (source: Dict, allowed: ReadonlySet<string>): Dict => {
  const out: Dict = {};
  for (const key of Object.keys(source)) {
    if (allowed.has(key)) out[key] = source[key];
  }
  return out;
};

const narrowChild = (parent: Dict, key: string, allowed: ReadonlySet<string>): Dict => {
  const child = parent[key];
  return isDict(child) ? { ...parent, [key]: pickAllowed(child, allowed) } : parent;
};

const narrowMistralToolCall = (toolCall: unknown): unknown =>
  isDict(toolCall) ? narrowChild(pickAllowed(toolCall, MISTRAL_TOOL_CALL_FIELDS), 'function', MISTRAL_FUNCTION_CALL_FIELDS) : toolCall;

const narrowMistralMessage = (message: unknown): unknown => {
  if (!isDict(message) || typeof message.role !== 'string') return message;
  const allowed = MISTRAL_MESSAGE_FIELDS_BY_ROLE[message.role];
  if (allowed === undefined) return message;
  const narrowed = pickAllowed(message, allowed);
  if (message.role === 'assistant' && Array.isArray(narrowed.tool_calls)) {
    narrowed.tool_calls = narrowed.tool_calls.map(narrowMistralToolCall);
  }
  return narrowed;
};

const narrowMistralTool = (tool: unknown): unknown =>
  isDict(tool) ? narrowChild(pickAllowed(tool, MISTRAL_TOOL_FIELDS), 'function', MISTRAL_FUNCTION_FIELDS) : tool;

export const normalizeVendorMistralOutbound = (
  payload: OpenAIChatCompletionsPayloadEx,
): OpenAIChatCompletionsPayloadEx => {
  const source = payload as unknown as Dict;
  const narrowed = pickAllowed(source, MISTRAL_REQUEST_FIELDS);
  if (narrowed.max_tokens === undefined && source.max_completion_tokens !== undefined) {
    narrowed.max_tokens = source.max_completion_tokens;
  }
  if (Array.isArray(narrowed.messages)) narrowed.messages = narrowed.messages.map(narrowMistralMessage);
  if (Array.isArray(narrowed.tools)) narrowed.tools = narrowed.tools.map(narrowMistralTool);
  if (isDict(source.stream_options)) {
    const kept = pickAllowed(source.stream_options, MISTRAL_STREAM_OPTIONS_FIELDS);
    if (Object.keys(kept).length > 0) narrowed.stream_options = kept;
  }
  return narrowed as unknown as OpenAIChatCompletionsPayload;
};

export const openaiChatCompletionsShapeEgressStage = openaiChatCompletionsFacts.defineStage({
  name: 'openai-chat-completions:shape-egress',
  through: {
    request: {
      needs: {
        candidate: required,
        model: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const flags = facts.model.enabledFlags;
    let payload = applyOpenAIChatRoleCompatibility(facts.payload, flags);
    if (facts.candidate.rules !== undefined) {
      payload = applyRulesToOpenAIChatCompletions(payload, facts.candidate.rules);
    }
    const isDeepSeek = hasFlag(flags, 'vendor-deepseek');
    if (isDeepSeek) payload = normalizeVendorDeepSeekOutbound(payload);
    if (hasFlag(flags, 'vendor-qwen')) payload = normalizeVendorQwenOutbound(payload);
    if (hasFlag(flags, 'vendor-mistral')) payload = normalizeVendorMistralOutbound(payload);

    const answer = await scope.next(payload === facts.payload ? facts : { ...facts, payload });
    if (!isDeepSeek || answer.outcome.kind !== 'stream') return answer;

    const wrapped = scope.wrapStream(answer.outcome.stream, cursor => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>> {
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (isOpenAIChatCompletionsErrorEvent(item.value)) {
            yield item;
            continue;
          }
          const rewritten = rewriteDeepSeekInboundDeltas(item.value);
          yield rewritten === item.value ? item : ok(rewritten);
        }
      } finally {
        cursor.discard();
      }
    })());

    return {
      ...answer,
      outcome: { kind: 'stream', stream: wrapped },
    };
  },
});

// ── Egress usage normalization (flat fields, exclusive cache fold, carrier chunk) ─

const FLAT_CACHE_FIELDS = ['prompt_cache_hit_tokens', 'prompt_cache_miss_tokens', 'cached_tokens'] as const;

export const normalizeOpenAIChatUsageObject = (
  usage: JsonObject,
  options: { readonly declaredExclusive: boolean; readonly identity: string },
): JsonObject => {
  let next: JsonObject | null = null;
  const ensureMutable = (): JsonObject => (next ??= { ...usage });

  // 1. Flat cache-read aliases -> prompt_tokens_details.cached_tokens.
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

  // 3. Exclusive cached-token fold (fail-loud RangeError via foldsExclusiveCacheTokens).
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
      const fold = foldsExclusiveCacheTokens(
        options.declaredExclusive,
        {
          inputTokens,
          outputTokens,
          totalTokens: readJsonNumber(current.total_tokens) ?? undefined,
          cacheRead,
          cacheWrite,
        },
        options.identity,
      );
      if (fold) {
        ensureMutable().prompt_tokens = inputTokens + cacheRead + cacheWrite;
      }
    }
  }

  return next ?? usage;
};

// Runs in egress below `computeUsage` and above `shapeEgress` so billing,
// translation, and client egress all observe canonical OpenAI usage chunks.
export const openaiChatCompletionsNormalizeUsageStage = openaiChatCompletionsFacts.defineStage({
  name: 'openai-chat-completions:normalize-usage',
  through: {
    request: {
      needs: {
        upstream: required,
        model: required,
      },
    },
    response: {
      needs: { outcome: required },
      provides: { outcome: required },
    },
  },
  execute: async (facts, scope) => {
    const declaredExclusive = hasFlag(facts.model.enabledFlags, 'usage-exclusive-cached-tokens');
    const identity = `${facts.upstream.id}/${facts.model.id}`;

    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const wrapped = scope.wrapStream(answer.outcome.stream, cursor => (async function* (): AsyncGenerator<Result<OpenAIChatCompletionsStreamEventEx, UpstreamStreamError>> {
      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (isOpenAIChatCompletionsErrorEvent(item.value)) {
            yield item;
            continue;
          }

          const chunk = item.value;
          const rawUsage = asJsonObject(chunk.usage);
          if (!rawUsage) {
            yield item;
            continue;
          }

          const normalizedUsage = normalizeOpenAIChatUsageObject(rawUsage, { declaredExclusive, identity });
          const typedUsage = normalizedUsage as unknown as NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

          if (chunk.choices.length > 0) {
            const { usage: _stripped, ...withoutUsage } = chunk;
            yield ok(withoutUsage);
            yield ok({ ...withoutUsage, choices: [], usage: typedUsage });
          } else if (normalizedUsage !== rawUsage) {
            yield ok({ ...chunk, usage: typedUsage });
          } else {
            yield item;
          }
        }
      } finally {
        cursor.discard();
      }
    })());

    return {
      ...answer,
      outcome: { kind: 'stream', stream: wrapped },
    };
  },
});

// ── Usage metering ────────────────────────────────────────────────────────────

type OpenAIChatCompletionsUsage = NonNullable<OpenAIChatCompletionsStreamEvent['usage']>;

export const billableUsageFromOpenAIChatCompletionsUsage = (
  usage: OpenAIChatCompletionsUsage,
  serviceTier: string | null | undefined,
): BillableUsage => {
  const extensions = usage as OpenAIChatCompletionsUsageEx;
  const cacheWrite = extensions.prompt_tokens_details?.cache_creation_input_tokens
    ?? (extensions.prompt_tokens_details as { cache_write_tokens?: number } | undefined)?.cache_write_tokens
    ?? 0;
  const { input, cacheRead } = splitInclusiveInputTokens(
    usage.prompt_tokens,
    usage.prompt_tokens_details?.cached_tokens,
    cacheWrite,
  );
  const tier = billableServiceTier(serviceTier);
  return {
    input,
    cacheRead,
    cacheWrite,
    cacheWrite1h: 0,
    output: usage.completion_tokens,
    ...(tier !== null ? { tier } : {}),
  };
};

export const billableUsageFromOpenAIChatCompletionsEvent = (
  event: OpenAIChatCompletionsStreamEventEx,
): BillableUsage | null => {
  if (isOpenAIChatCompletionsErrorEvent(event)) return null;
  return event.usage ? billableUsageFromOpenAIChatCompletionsUsage(event.usage, event.service_tier) : null;
};

export const openaiChatCompletionsComputeUsageStage = createComputeUsageStage<'openaiChatCompletions'>({
  name: 'openai-chat-completions:compute-usage',
  createStreamAccumulator: ctx => {
    let latestBillable: BillableUsage | null = null;
    return {
      observe: event => {
        const reported = billableUsageFromOpenAIChatCompletionsEvent(event);
        if (reported !== null) latestBillable = reported;
      },
      finish: ({ completedNormally }) => {
        if (latestBillable !== null) {
          return [usageEntryFromTokenUsage(ctx.identity, tokenUsageFromBillableUsage(latestBillable))];
        }
        return completedNormally ? [requestOnlyUsageEntry(ctx.identity)] : [];
      },
    };
  },
});
