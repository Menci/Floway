import {
  openaiResponsesBodySpace,
  openaiResponsesInputProtocolError,
  openaiResponsesTarget,
  openaiResponsesWebSocketSpace,
} from './facts.ts';
import {
  lowerAgentMessageContent,
  lowerStandaloneToolOutputContent,
  normalizeAssistantInputText,
} from './lib/items.ts';
import { rewriteOpenAIResponsesInboundUsageEvent } from './lib/usage.ts';
import { recordUsage } from '../../../shared/telemetry/usage.ts';
import { telemetryIdentityForCandidate } from '../../common/compute-usage.ts';
import { applyRulesToOpenAIResponses } from '../common/alias-rules.ts';
import {
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../common/stream-compatibility.ts';
import {
  getHeader,
  ok,
  optional,
  required,
  unwrapSecret,
  type Result,
} from '@floway-dev/pipeline';
import {
  collectOpenAIResponsesTools,
  openaiResponsesResultToEvents,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesPayloadEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import { hasFlag, type UpstreamStreamError } from '@floway-dev/upstream';

export const normalizeAssistantInputStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:normalize-assistant-input',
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
    const normalizedInput = normalizeAssistantInputText(facts.payload.input);
    const needsModelUpdate = facts.payload.model !== facts.model.id;
    const payload = needsModelUpdate || normalizedInput !== facts.payload.input
      ? { ...facts.payload, model: facts.model.id, input: normalizedInput }
      : facts.payload;
    return await scope.next({ ...facts, payload });
  },
});

// Lowers `agent_message` items to framed user messages when the target is not
// OpenAI Responses (translators do not support it) or when
// `openai-responses-agent-message-shim` is enabled.
// https://github.com/openai/codex/blob/0a2eb4696c26ac33204bcd255721ab30220a4774/codex-rs/protocol/src/models.rs#L1036-L1046
export const agentMessageShimStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:agent-message-shim',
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
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const targetApi = openaiResponsesTarget.pick(facts.model.endpoints);
    if (targetApi === 'openaiResponses' && !hasFlag(facts.model, 'openai-responses-agent-message-shim')) {
      return await scope.next(facts);
    }
    if (!facts.payload.input.some(item => item.type === 'agent_message')) {
      return await scope.next(facts);
    }

    const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
    for (const item of facts.payload.input) {
      if (item.type !== 'agent_message') {
        loweredInput.push(item);
        continue;
      }
      const lowered = lowerAgentMessageContent(item);
      if (!lowered.ok) {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: openaiResponsesInputProtocolError({ message: lowered.message, param: lowered.param }),
          },
        };
      }
      loweredInput.push({ type: 'message', role: 'user', content: lowered.content });
    }

    return await scope.next({
      ...facts,
      payload: { ...facts.payload, input: loweredInput },
    });
  },
});

// Lowers `function_call_output` items without `call_id` to `<external_{name}>`
// user messages when the target is not OpenAI Responses or when
// `openai-responses-standalone-tool-output-shim` is enabled.
// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L35-L46
// https://github.com/openai/codex/issues/42088
export const standaloneToolOutputShimStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:standalone-tool-output-shim',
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
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const targetApi = openaiResponsesTarget.pick(facts.model.endpoints);
    if (targetApi === 'openaiResponses' && !hasFlag(facts.model, 'openai-responses-standalone-tool-output-shim')) {
      return await scope.next(facts);
    }
    if (!facts.payload.input.some(item => item.type === 'function_call_output' && item.call_id == null)) {
      return await scope.next(facts);
    }

    const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
    for (const [index, item] of facts.payload.input.entries()) {
      if (item.type !== 'function_call_output' || item.call_id != null) {
        loweredInput.push(item);
        continue;
      }
      const lowered = lowerStandaloneToolOutputContent(item, index);
      if (!lowered.ok) {
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: openaiResponsesInputProtocolError({ message: lowered.message, param: lowered.param }),
          },
        };
      }
      loweredInput.push({ type: 'message', role: 'user', content: lowered.content });
    }

    return await scope.next({
      ...facts,
      payload: { ...facts.payload, input: loweredInput },
    });
  },
});

// Pure helper shared with `/responses/compact` native egress.
export const applyOpenAIResponsesRoleCompatibility = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'>,
>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  const rewriteSystemToDeveloper = hasFlag(flags, 'rewrite-system-to-developer');
  const rewriteDeveloperToSystem = hasFlag(flags, 'rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = hasFlag(flags, 'rewrite-mid-conv-system-to-user');
  if (!rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) {
    return payload;
  }

  let crossedLeadingSystemRun = false;
  let mutated = false;
  const input = payload.input.map(item => {
    let mapped: CanonicalOpenAIResponsesInputItem = item;
    if (mapped.type === 'message' && rewriteSystemToDeveloper && mapped.role === 'system') {
      mapped = { ...mapped, role: 'developer' };
    }
    if (mapped.type === 'message' && rewriteDeveloperToSystem && mapped.role === 'developer') {
      mapped = { ...mapped, role: 'system' };
    }
    const isSystemMessage = mapped.type === 'message' && mapped.role === 'system';
    if (!crossedLeadingSystemRun && !isSystemMessage) crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.type === 'message' && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    if (mapped !== item) mutated = true;
    return mapped;
  });
  return mutated ? { ...payload, input } : payload;
};

export const applyRoleCompatibilityStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:apply-role-compatibility',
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
    const payload = applyOpenAIResponsesRoleCompatibility(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

export const applyAliasRulesStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:apply-alias-rules',
  through: {
    request: {
      needs: {
        candidate: required,
        payload: required,
      },
      provides: {
        payload: required,
      },
    },
  },
  execute: async (facts, scope) => {
    if (facts.candidate.rules === undefined) return await scope.next(facts);
    const updated = applyRulesToOpenAIResponses(facts.payload, facts.candidate.rules) as CanonicalOpenAIResponsesPayload;
    return await scope.next(updated === facts.payload ? facts : { ...facts, payload: updated });
  },
});

// Responses can reject a bare function_call when its name only appears in
// previously loaded namespaces. Explicit `namespace: null` preserves it.
// https://github.com/github/copilot-cli/issues/5400
export const applyNullUnresolvedFunctionCallNamespace = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'> & { readonly tools?: CanonicalOpenAIResponsesPayload['tools'] },
>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  if (!hasFlag(flags, 'openai-responses-null-unresolved-function-call-namespace')) {
    return payload;
  }

  const defaultToolNames = new Set(payload.tools?.flatMap(tool =>
    tool.type === 'function' || tool.type === 'custom' ? [tool.name] : []));
  const namespacedToolNames = new Set<string>();
  let mutated = false;
  const input = payload.input.map(item => {
    if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
      for (const tool of item.tools) {
        if (tool.type === 'function' || tool.type === 'custom') defaultToolNames.add(tool.name);
        else if (tool.type === 'namespace') {
          for (const member of tool.tools) namespacedToolNames.add(member.name);
        }
      }
    }
    if (
      item.type === 'function_call'
      && item.namespace === undefined
      && namespacedToolNames.has(item.name)
      && !defaultToolNames.has(item.name)
    ) {
      mutated = true;
      return { ...item, namespace: null };
    }
    return item;
  });
  return mutated ? { ...payload, input } : payload;
};

export const nullUnresolvedFunctionCallNamespaceStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:null-unresolved-function-call-namespace',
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
    const payload = applyNullUnresolvedFunctionCallNamespace(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

const hasForcedToolChoice = (payload: { readonly tool_choice?: OpenAIResponsesPayloadEx['tool_choice'] | undefined }): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

export const applyDisableReasoningOnForcedToolChoice = <
  TPayload extends { readonly tool_choice?: OpenAIResponsesPayloadEx['tool_choice'] | undefined; readonly reasoning?: OpenAIResponsesPayloadEx['reasoning'] | undefined },
>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  if (!hasFlag(flags, 'disable-reasoning-on-forced-tool-choice')) return payload;
  if (!hasForcedToolChoice(payload)) return payload;
  return { ...payload, reasoning: { effort: 'none' } };
};

export const disableReasoningOnForcedToolChoiceStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:disable-reasoning-on-forced-tool-choice',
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
    const payload = applyDisableReasoningOnForcedToolChoice(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

export const applyNormalizeEmptyToolsToolChoice = <
  TPayload extends Pick<CanonicalOpenAIResponsesPayload, 'input'> & { readonly tools?: CanonicalOpenAIResponsesPayload['tools']; readonly tool_choice?: CanonicalOpenAIResponsesPayload['tool_choice'] },
>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  if (!hasFlag(flags, 'empty-tools-tool-choice-none')) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  if (collectOpenAIResponsesTools(payload as unknown as CanonicalOpenAIResponsesPayload).length !== 0) return payload;
  return { ...payload, tool_choice: 'none' };
};

export const normalizeEmptyToolsToolChoiceStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:normalize-empty-tools-tool-choice',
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
    const payload = applyNormalizeEmptyToolsToolChoice(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

export const applyStripPromptCacheKey = <
  TPayload extends { readonly prompt_cache_key?: unknown },
>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  if (!hasFlag(flags, 'strip-prompt-cache-key')) return payload;
  if (payload.prompt_cache_key === undefined) return payload;
  const { prompt_cache_key: _stripped, ...restPayload } = payload;
  return restPayload as TPayload;
};

export const stripPromptCacheKeyStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:strip-prompt-cache-key',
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
    const payload = applyStripPromptCacheKey(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

export const forceStoreFalseStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:force-store-false',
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
    if (!hasFlag(facts.model, 'openai-responses-store-false')) return await scope.next(facts);
    if (facts.payload.store === false) return await scope.next(facts);
    return await scope.next({
      ...facts,
      payload: { ...facts.payload, store: false },
    });
  },
});

export const normalizeUsageStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:normalize-usage',
  through: {
    request: {
      needs: {
        candidate: required,
      },
    },
    response: {
      needs: {
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;

    const declaredExclusive = hasFlag(facts.candidate.model, 'usage-exclusive-cached-tokens');
    const identity = `${facts.candidate.upstream.id}/${facts.candidate.model.id}`;

    const wrappedStream = scope.wrapStream(answer.outcome.stream, cursor =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        try {
          for await (const item of cursor) {
            if (!item.ok) {
              yield item;
              while (!(await cursor.next()).done) {
                // Drain to native EOF so egress metering/performance settle cleanly.
              }
              return;
            }
            const normalized = rewriteOpenAIResponsesInboundUsageEvent(
              item.value,
              declaredExclusive,
              identity,
            );
            yield normalized === item.value ? item : ok(normalized);
          }
        } finally {
          cursor.discard();
        }
      })());

    return {
      ...answer,
      outcome: { kind: 'stream', stream: wrappedStream },
    };
  },
});

// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
export const applyVendorDeepSeekNormalize = <TPayload extends Record<string, unknown>>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  if (!hasFlag(flags, 'vendor-deepseek')) return payload;
  const reasoning = payload.reasoning as OpenAIResponsesPayloadEx['reasoning'] | undefined;
  if (reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  return { ...restPayload, thinking: { type: 'disabled' } } as unknown as TPayload;
};

export const vendorDeepSeekNormalizeStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:vendor-deepseek-normalize',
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
    const payload = applyVendorDeepSeekNormalize(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const applyVendorQwenNormalize = <TPayload extends Record<string, unknown>>(
  payload: TPayload,
  flags: readonly Parameters<typeof hasFlag>[1][],
): TPayload => {
  if (!hasFlag(flags, 'vendor-qwen')) return payload;
  const reasoning = payload.reasoning as OpenAIResponsesPayloadEx['reasoning'] | undefined;
  if (reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  return { ...restPayload, enable_thinking: false } as unknown as TPayload;
};

export const vendorQwenNormalizeStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:vendor-qwen-normalize',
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
    const payload = applyVendorQwenNormalize(facts.payload, facts.model.enabledFlags);
    return await scope.next(payload === facts.payload ? facts : { ...facts, payload });
  },
});

export const serializeStreamItemsStage = openaiResponsesBodySpace.defineStage({
  name: 'openai-responses:serialize-stream-items',
  through: {
    request: {
      needs: {
        'http.headers': required,
        model: required,
      },
    },
    response: {
      needs: {
        outcome: required,
      },
      provides: {
        outcome: required,
      },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.outcome.kind !== 'stream') return answer;
    const rawUserAgent = getHeader(facts['http.headers'], 'user-agent');
    const userAgent = rawUserAgent === undefined ? null : unwrapSecret(rawUserAgent);
    const enabled = shouldSerializeStreamItems(facts.model.enabledFlags, 'openaiResponses', userAgent);
    if (!enabled) return answer;
    return {
      ...answer,
      outcome: {
        kind: 'stream',
        stream: serializeOpenAIResponsesStream(scope, answer.outcome.stream, true),
      },
    };
  },
});

// Codex opens every WebSocket session with a `generate: false` prewarm. Answer
// locally on the WebSocket pipeline only so HTTP `generate: false` is never
// intercepted, while committing the staged input snapshot and recording a
// zero-token request row without dialing an upstream.
// https://github.com/openai/codex/blob/6989c6548b3737f108e2bb5ae1171b1d2032e30c/codex-rs/core/src/client.rs#L2181-L2184
export const answerWebSocketWarmupStage = openaiResponsesWebSocketSpace.defineStage({
  name: 'openai-responses:answer-websocket-warmup',
  through: {
    request: {
      needs: {
        candidate: required,
        payload: required,
        'ws.warmup': optional,
      },
    },
  },
  return: {
    http: required,
    outcome: required,
  },
  execute: async (facts, scope) => {
    const isWarmup = facts['ws.warmup'] === true || facts.payload.generate === false;
    if (!isWarmup) return await scope.next(facts);

    const identity = telemetryIdentityForCandidate(facts.candidate, facts.candidate.model.id);
    const keyId = scope.services.auth.apiKey.id;
    scope.services.dump?.success(identity, null);
    scope.detach(async workerScope => {
      await recordUsage(keyId, identity, {}, {}, workerScope.services.gatewayRepo);
    });

    const result: OpenAIResponsesResultEx = {
      id: '',
      object: 'response',
      model: facts.candidate.model.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };

    const stream = scope.createStream(() =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        for (const frame of openaiResponsesResultToEvents(result, { genericOutputItems: true })) {
          yield ok(frame.event);
        }
      })());

    return {
      http: null,
      outcome: { kind: 'stream', stream },
    };
  },
});
