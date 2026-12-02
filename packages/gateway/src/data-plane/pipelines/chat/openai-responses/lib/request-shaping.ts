import { applyOpenAIResponsesRoleCompatibility } from '../../common/lib/role-compatibility.ts';
import { chatTargetPicker } from '../../common/lib/target-picker.ts';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  collectOpenAIResponsesTools,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesPayloadEx,
} from '@floway-dev/protocols/openai-responses';
import type { FlagId } from '@floway-dev/upstream';

export const openaiResponsesTarget = chatTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

export const applyRulesToUpstreamOpenAIResponses = (
  payload: CanonicalOpenAIResponsesPayload,
  rules: AliasRules | undefined,
): CanonicalOpenAIResponsesPayload => {
  if (rules === undefined) return payload;
  let next = payload;
  if (rules.reasoning !== undefined) {
    const { effort, summary } = rules.reasoning;
    if (effort !== undefined || summary !== undefined) {
      next = {
        ...next,
        reasoning: {
          ...(next.reasoning ?? {}),
          ...(effort !== undefined ? { effort } : {}),
          ...(summary !== undefined ? { summary } : {}),
        },
      };
    }
  }
  if (rules.verbosity !== undefined) {
    next = {
      ...next,
      text: { ...(next.text ?? {}), verbosity: rules.verbosity },
    };
  }
  if (rules.serviceTier !== undefined) {
    next = { ...next, service_tier: rules.serviceTier };
  }
  return next;
};

// Responses can reject a bare function_call when its name only appears in
// previously loaded namespaces. Explicit null preserves the unresolved call.
// https://github.com/github/copilot-cli/issues/5400
export const nullUnresolvedFunctionCallNamespace = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('openai-responses-null-unresolved-function-call-namespace')) return payload;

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

const hasForcedToolChoice = (payload: OpenAIResponsesPayloadEx): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

export const disableOpenAIResponsesReasoningOnForcedToolChoice = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('disable-reasoning-on-forced-tool-choice')) return payload;
  if (!hasForcedToolChoice(payload)) return payload;
  return { ...payload, reasoning: { effort: 'none' } };
};

export const normalizeOpenAIResponsesEmptyToolsToolChoice = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('empty-tools-tool-choice-none')) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  if (collectOpenAIResponsesTools(payload).length !== 0) return payload;
  return { ...payload, tool_choice: 'none' };
};

export const stripPromptCacheKey = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('strip-prompt-cache-key')) return payload;
  if (payload.prompt_cache_key === undefined) return payload;
  const { prompt_cache_key: _stripped, ...rest } = payload;
  return rest;
};

export const forceStoreFalse = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('openai-responses-store-false')) return payload;
  return { ...payload, store: false };
};

// DeepSeek uses top-level `thinking: { type: 'disabled' }` instead of `reasoning.effort: 'none'`.
// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
export const applyVendorDeepSeekOpenAIResponsesNormalize = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('vendor-deepseek')) return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...rest } = payload;
  return { ...rest, thinking: { type: 'disabled' } } as CanonicalOpenAIResponsesPayload;
};

// Qwen uses top-level `enable_thinking: false` instead of `reasoning.effort: 'none'`.
// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const applyVendorQwenOpenAIResponsesNormalize = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!enabledFlags.includes('vendor-qwen')) return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...rest } = payload;
  return { ...rest, enable_thinking: false } as CanonicalOpenAIResponsesPayload;
};

// Cohesive egress request shaping for native OpenAI Responses generate/compact
// calls, preserving the exact relative ordering of flag transforms.
export const shapeOpenAIResponsesEgressPayload = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
  rules: AliasRules | undefined,
): CanonicalOpenAIResponsesPayload => {
  let next = nullUnresolvedFunctionCallNamespace(payload, enabledFlags);
  next = disableOpenAIResponsesReasoningOnForcedToolChoice(next, enabledFlags);
  next = normalizeOpenAIResponsesEmptyToolsToolChoice(next, enabledFlags);
  next = applyOpenAIResponsesRoleCompatibility(next, enabledFlags);
  next = stripPromptCacheKey(next, enabledFlags);
  next = forceStoreFalse(next, enabledFlags);
  next = applyVendorDeepSeekOpenAIResponsesNormalize(next, enabledFlags);
  next = applyVendorQwenOpenAIResponsesNormalize(next, enabledFlags);
  next = applyRulesToUpstreamOpenAIResponses(next, rules);
  return next;
};
