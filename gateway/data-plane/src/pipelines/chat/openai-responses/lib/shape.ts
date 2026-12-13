import { chatTargetPicker } from '../../common/index.ts';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  collectOpenAIResponsesTools,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

// Covers both generate and compact: every non-Responses target is reachable
// via the compact shim, which pivots compact to generate dispatch.
export const openaiResponsesTargetPicker = chatTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

export const applyOpenAIResponsesRoleCompatibility = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
  isContinuation = false,
): CanonicalOpenAIResponsesPayload<TText> => {
  const instructionRole = options.instructionRole;
  const rewriteMidConvSystemToUser = options.inlineSystem === 'rewrite-all';
  if (instructionRole === 'preserve' && !rewriteMidConvSystemToUser) {
    return payload;
  }

  let crossedLeadingSystemRun = isContinuation || payload.previous_response_id != null;
  let mutated = false;
  const input = payload.input.map(item => {
    let mapped: CanonicalOpenAIResponsesInputItem<TText> = item;
    if (mapped.type === 'message' && instructionRole === 'developer' && mapped.role === 'system') {
      mapped = { ...mapped, role: 'developer' };
    } else if (mapped.type === 'message' && instructionRole === 'system' && mapped.role === 'developer') {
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
export const nullOpenAIResponsesUnresolvedFunctionCallNamespace = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (!options.openaiResponsesNullUnresolvedFunctionCallNamespace) {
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

const hasForcedToolChoice = (payload: CanonicalOpenAIResponsesPayload<TextValue>): boolean => {
  const toolChoice = payload.tool_choice;
  if (toolChoice === undefined || toolChoice === null) return false;
  if (typeof toolChoice === 'string') return toolChoice === 'required';
  return true;
};

export const disableOpenAIResponsesReasoningOnForcedToolChoice = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (!options.disableReasoningOnForcedToolChoice) return payload;
  if (!hasForcedToolChoice(payload)) return payload;
  return { ...payload, reasoning: { effort: 'none' } };
};

export const normalizeOpenAIResponsesEmptyToolsToolChoice = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (!options.emptyToolsToolChoiceNone) return payload;
  if (!Array.isArray(payload.tools) || payload.tools.length !== 0) return payload;
  if (collectOpenAIResponsesTools(payload).length !== 0) return payload;
  return { ...payload, tool_choice: 'none' };
};

export const stripOpenAIResponsesPromptCacheKey = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (!options.stripPromptCacheKey) return payload;
  if (payload.prompt_cache_key === undefined) return payload;
  const { prompt_cache_key: _stripped, ...restPayload } = payload;
  return restPayload;
};

// https://api-docs.deepseek.com/zh-cn/guides/thinking_mode
export const normalizeOpenAIResponsesVendorDeepSeek = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.vendorDialect !== 'deepseek') return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  const next = { ...restPayload, thinking: { type: 'disabled' } };
  return next;
};

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const normalizeOpenAIResponsesVendorQwen = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.vendorDialect !== 'qwen') return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  const next = { ...restPayload, enable_thinking: false };
  return next;
};

export const forceOpenAIResponsesStoreFalse = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.openaiResponsesStore !== 'force-false') return payload;
  if (payload.store === false) return payload;
  return { ...payload, store: false };
};
