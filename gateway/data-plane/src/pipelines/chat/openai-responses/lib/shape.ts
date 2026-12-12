import { chatTargetPicker } from '../../common/index.ts';
import {
  collectOpenAIResponsesTools,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import { hasFlag, type FlagId } from '@floway-dev/upstream';

// Covers both generate and compact: every non-Responses target is reachable
// via the compact shim, which pivots compact to generate dispatch.
export const openaiResponsesTargetPicker = chatTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

export const applyOpenAIResponsesRoleCompatibility = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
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

// Responses can reject a bare function_call when its name only appears in
// previously loaded namespaces. Explicit `namespace: null` preserves it.
// https://github.com/github/copilot-cli/issues/5400
export const nullOpenAIResponsesUnresolvedFunctionCallNamespace = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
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

const hasForcedToolChoice = (payload: CanonicalOpenAIResponsesPayload): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

export const disableOpenAIResponsesReasoningOnForcedToolChoice = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!hasFlag(flags, 'disable-reasoning-on-forced-tool-choice')) return payload;
  if (!hasForcedToolChoice(payload)) return payload;
  return { ...payload, reasoning: { effort: 'none' } };
};

export const normalizeOpenAIResponsesEmptyToolsToolChoice = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!hasFlag(flags, 'empty-tools-tool-choice-none')) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  if (collectOpenAIResponsesTools(payload).length !== 0) return payload;
  return { ...payload, tool_choice: 'none' };
};

export const stripOpenAIResponsesPromptCacheKey = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!hasFlag(flags, 'strip-prompt-cache-key')) return payload;
  if (payload.prompt_cache_key === undefined) return payload;
  const { prompt_cache_key: _stripped, ...restPayload } = payload;
  return restPayload;
};

// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
export const normalizeOpenAIResponsesVendorDeepSeek = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!hasFlag(flags, 'vendor-deepseek')) return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  const next = { ...restPayload, thinking: { type: 'disabled' } };
  return next;
};

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const normalizeOpenAIResponsesVendorQwen = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!hasFlag(flags, 'vendor-qwen')) return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  const next = { ...restPayload, enable_thinking: false };
  return next;
};

export const forceOpenAIResponsesStoreFalse = (
  payload: CanonicalOpenAIResponsesPayload,
  flags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  if (!hasFlag(flags, 'openai-responses-store-false')) return payload;
  if (payload.store === false) return payload;
  return { ...payload, store: false };
};
