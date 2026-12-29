import { chatTargetPicker } from '../../common/index.ts';
import { isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import {
  collectOpenAIResponsesTools,
  mapOpenAIResponsesTools,
  WEB_SEARCH_HOSTED_TYPE_NAMES,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesTool,
  type OpenAIResponsesToolChoice,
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
): CanonicalOpenAIResponsesPayload<TText> => {
  const instructionRole = options.instructionRole;
  const rewriteMidConvSystemToUser = options.inlineSystem === 'rewrite-all';
  if (instructionRole === 'preserve' && !rewriteMidConvSystemToUser) {
    return payload;
  }

  if (instructionRole === 'user') {
    const topLevelInstructions = payload.instructions != null && isTextValueNonEmpty(payload.instructions)
      ? payload.instructions
      : undefined;
    const first = payload.input[0];
    const needsEmptyInstructions = topLevelInstructions !== undefined || first?.type !== 'message' || first.role !== 'user';
    let mutated = topLevelInstructions !== undefined || (needsEmptyInstructions && payload.instructions !== '');
    const input = payload.input.map((item): CanonicalOpenAIResponsesInputItem<TText> => {
      if (item.type === 'message' && (item.role === 'system' || item.role === 'developer')) {
        mutated = true;
        return { ...item, role: 'user' };
      }
      return item;
    });
    if (topLevelInstructions !== undefined) {
      input.unshift({ type: 'message', role: 'user', content: topLevelInstructions });
    }
    if (!mutated) return payload;
    return {
      ...payload,
      input,
      ...(needsEmptyInstructions ? { instructions: '' as TText } : {}),
    };
  }

  let crossedLeadingSystemRun = false;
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

const hostedSearchTypes: ReadonlySet<string> = new Set(WEB_SEARCH_HOSTED_TYPE_NAMES);

// DeepSeek rejects user_location. Keep other options and let it validate forced choices.
// https://api-docs.deepseek.com/zh-cn/guides/web_tools#declare-tools
const deepSeekSearchTool = (tool: Record<string, unknown>): Record<string, unknown> => {
  if (typeof tool.type !== 'string' || !hostedSearchTypes.has(tool.type)) return tool;
  const { user_location: _location, ...rest } = tool;
  return { ...rest, type: 'deepseek_web_search' };
};

export const adaptDeepSeekWebSearch = <TText extends TextValue>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.vendorDialect !== 'deepseek' || options.openaiResponsesWebSearch !== 'native') return payload;
  if (!collectOpenAIResponsesTools(payload).some(tool => hostedSearchTypes.has(tool.type))) return payload;

  const mapped = mapOpenAIResponsesTools(payload, <T extends TextValue>(tool: OpenAIResponsesTool<T>) =>
    deepSeekSearchTool(tool) as OpenAIResponsesTool<T>);
  const choice = payload.tool_choice;
  if (choice == null || typeof choice === 'string') return mapped;
  const toolChoice = choice.type === 'allowed_tools'
    ? { ...choice, tools: choice.tools.map(deepSeekSearchTool) }
    : deepSeekSearchTool(choice) as OpenAIResponsesToolChoice;
  return { ...mapped, tool_choice: toolChoice };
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
