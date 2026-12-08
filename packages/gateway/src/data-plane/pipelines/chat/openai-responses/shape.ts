import {
  lowerAgentMessageContent,
  lowerStandaloneToolOutputContent,
  normalizeAssistantInputText,
} from './lib/items.ts';
import { rewriteOpenAIResponsesInboundUsageEvent } from './lib/usage.ts';
import {
  openaiResponsesInputProtocolError,
  openaiResponsesTarget,
} from './space.ts';
import { recordUsage } from '../../../shared/telemetry/usage.ts';
import { telemetryIdentityForCandidate } from '../../common/metering.ts';
import { gatewayCoreSpaces } from '../../common/space.ts';
import { applyRulesToOpenAIResponses } from '../common/alias-rules.ts';
import {
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../common/stream-compatibility.ts';
import {
  createStream,
  getHeader,
  ok,
  required,
  transformStream,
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
import { hasFlag, streamOutcome, type UpstreamStreamError } from '@floway-dev/upstream';

export const normalizeAssistantInputStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:normalize-assistant-input',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const normalizedInput = normalizeAssistantInputText(req.payload.input);
    const needsModelUpdate = req.payload.model !== req.model.id;
    const payload = needsModelUpdate || normalizedInput !== req.payload.input
      ? { ...req.payload, model: req.model.id, input: normalizedInput }
      : req.payload;
    return await scope.next({ ...req, payload });
  },
});

// Lowers `agent_message` items to framed user messages when the target is not
// OpenAI Responses (translators do not support it) or when
// `openai-responses-agent-message-shim` is enabled.
// https://github.com/openai/codex/blob/0a2eb4696c26ac33204bcd255721ab30220a4774/codex-rs/protocol/src/models.rs#L1036-L1046
export const agentMessageShimStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:agent-message-shim',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  shortCircuit: {
    http: required,
    outcome: required,
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses' && !hasFlag(req.model, 'openai-responses-agent-message-shim')) {
      return await scope.next(req);
    }
    if (!req.payload.input.some(item => item.type === 'agent_message')) {
      return await scope.next(req);
    }

    const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
    for (const item of req.payload.input) {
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
      ...req,
      payload: { ...req.payload, input: loweredInput },
    });
  },
});

// Lowers `function_call_output` items without `call_id` to `<external_{name}>`
// user messages when the target is not OpenAI Responses or when
// `openai-responses-standalone-tool-output-shim` is enabled.
// https://github.com/openai/codex/blob/8011b92bc82d4cc1b6dc3f35c0cd28768c797c97/codex-rs/context-fragments/src/additional_context.rs#L35-L46
// https://github.com/openai/codex/issues/42088
export const standaloneToolOutputShimStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:standalone-tool-output-shim',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  shortCircuit: {
    http: required,
    outcome: required,
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTarget.pick(req.model.endpoints);
    if (targetApi === 'openaiResponses' && !hasFlag(req.model, 'openai-responses-standalone-tool-output-shim')) {
      return await scope.next(req);
    }
    if (!req.payload.input.some(item => item.type === 'function_call_output' && item.call_id == null)) {
      return await scope.next(req);
    }

    const loweredInput: CanonicalOpenAIResponsesInputItem[] = [];
    for (const [index, item] of req.payload.input.entries()) {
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
      ...req,
      payload: { ...req.payload, input: loweredInput },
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

export const applyRoleCompatibilityStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:apply-role-compatibility',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyOpenAIResponsesRoleCompatibility(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});

export const applyAliasRulesStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:apply-alias-rules',
  request: {
    needs: {
      candidate: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    if (req.candidate.rules === undefined) return await scope.next(req);
    const updated = applyRulesToOpenAIResponses(req.payload, req.candidate.rules) as CanonicalOpenAIResponsesPayload;
    return await scope.next(updated === req.payload ? req : { ...req, payload: updated });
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

export const nullUnresolvedFunctionCallNamespaceStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:null-unresolved-function-call-namespace',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyNullUnresolvedFunctionCallNamespace(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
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

export const disableReasoningOnForcedToolChoiceStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:disable-reasoning-on-forced-tool-choice',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyDisableReasoningOnForcedToolChoice(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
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

export const normalizeEmptyToolsToolChoiceStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:normalize-empty-tools-tool-choice',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyNormalizeEmptyToolsToolChoice(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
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

export const stripPromptCacheKeyStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:strip-prompt-cache-key',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyStripPromptCacheKey(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});

export const forceStoreFalseStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:force-store-false',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    if (!hasFlag(req.model, 'openai-responses-store-false')) return await scope.next(req);
    if (req.payload.store === false) return await scope.next(req);
    return await scope.next({
      ...req,
      payload: { ...req.payload, store: false },
    });
  },
});

export const normalizeUsageStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:normalize-usage',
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
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.outcome.kind !== 'stream') return res;

    const declaredExclusive = hasFlag(req.candidate.model, 'usage-exclusive-cached-tokens');
    const identity = `${req.candidate.upstream.id}/${req.candidate.model.id}`;

    const wrappedStream = transformStream(scope, res.outcome.stream, reader =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        try {
          for await (const item of reader) {
            if (!item.ok) {
              yield item;
              while (!(await reader.next()).done) {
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
          reader.discard();
        }
      })());

    return {
      ...res,
      outcome: streamOutcome(wrappedStream),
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

export const vendorDeepSeekNormalizeStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:vendor-deepseek-normalize',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyVendorDeepSeekNormalize(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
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

export const vendorQwenNormalizeStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:vendor-qwen-normalize',
  request: {
    needs: {
      model: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    const payload = applyVendorQwenNormalize(req.payload, req.model.enabledFlags);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});

export const serializeStreamItemsStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:serialize-stream-items',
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
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.outcome.kind !== 'stream') return res;
    const userAgent = getHeader(req['http.headers'], 'user-agent') ?? null;
    const enabled = shouldSerializeStreamItems(req.model.enabledFlags, 'openaiResponses', userAgent);
    if (!enabled) return res;
    return {
      ...res,
      outcome: streamOutcome(serializeOpenAIResponsesStream(scope, res.outcome.stream, true)),
    };
  },
});

// Codex opens every WebSocket session with a `generate: false` prewarm. Answer
// locally on the WebSocket pipeline only so HTTP `generate: false` is never
// intercepted, while committing the staged input snapshot and recording a
// zero-token request row without dialing an upstream.
// https://github.com/openai/codex/blob/6989c6548b3737f108e2bb5ae1171b1d2032e30c/codex-rs/core/src/client.rs#L2181-L2184
export const answerWebSocketWarmupStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'openai-responses:answer-websocket-warmup',
  request: {
    needs: {
      candidate: required,
      payload: required,
    },
  },
  shortCircuit: {
    http: required,
    outcome: required,
  },
  execute: async (req, scope) => {
    if (req.payload.generate !== false) return await scope.next(req);

    const identity = telemetryIdentityForCandidate(req.candidate, req.candidate.model.id);
    const keyId = scope.services.auth.apiKey.id;
    scope.services.dump?.success(identity, null);
    scope.detach(async services => {
      await recordUsage(keyId, identity, {}, {}, services.gatewayRepo);
    });

    const result: OpenAIResponsesResultEx = {
      id: '',
      object: 'response',
      model: req.candidate.model.id,
      status: 'completed',
      output: [],
      error: null,
      incomplete_details: null,
      usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
    };

    const stream = createStream(scope, () =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, UpstreamStreamError>> {
        for (const frame of openaiResponsesResultToEvents(result, { genericOutputItems: true })) {
          yield ok(frame.event);
        }
      })());

    return {
      http: null,
      outcome: streamOutcome(stream),
    };
  },
});
