import {
  chatTargetPicker,
  clampMinMaxTokens,
  formatCacheBustMarker,
  joinTextValues,
  prependCacheBustLine,
} from '../../common/index.ts';
import { isTextValue, isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import {
  collectOpenAIResponsesTools,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesAssistantInputContent,
  type OpenAIResponsesInputContent,
  type OpenAIResponsesInputMessage,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamOptionValues } from '@floway-dev/upstream';

// Covers both generate and compact: every non-Responses target is reachable
// via the compact shim, which pivots compact to generate dispatch.
export const openaiResponsesTargetPicker = chatTargetPicker([
  'openaiResponses',
  'anthropicMessages',
  'openaiChatCompletions',
  'geminiGenerateContent',
], 'openaiResponsesTargetProtocol');

export const applyOpenAIResponsesForceBreakPrefixCache = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (!options.forceBreakPrefixCache) return payload;
  const instructions = payload.instructions != null && isTextValueNonEmpty(payload.instructions)
    ? prependCacheBustLine(payload.instructions)
    : formatCacheBustMarker() as TText;
  return { ...payload, instructions };
};

const openAIResponsesAssistantToUserMessage = <TText extends TextValue>(
  item: Extract<OpenAIResponsesInputMessage<TText>, { role: 'assistant' }>,
): OpenAIResponsesInputMessage<TText> => {
  if (!Array.isArray(item.content)) {
    return { type: 'message', role: 'user', content: item.content };
  }
  const content: OpenAIResponsesInputContent<TText>[] = item.content.map((block: OpenAIResponsesAssistantInputContent<TText>) => {
    if (block.type === 'output_text' || block.type === 'input_text') {
      return { type: 'input_text' as const, text: block.text };
    }
    if (block.type === 'refusal') {
      return { type: 'input_text' as const, text: block.refusal };
    }
    return block as OpenAIResponsesInputContent<TText>;
  });
  return { type: 'message', role: 'user', content };
};

export const applyOpenAIResponsesAssistantPrefill = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.assistantPrefill === 'allow' || payload.input.length === 0) return payload;
  let splitIndex = payload.input.length;
  while (splitIndex > 0) {
    const candidate = payload.input[splitIndex - 1]!;
    if (candidate.type !== 'message' || candidate.role !== 'assistant') break;
    splitIndex -= 1;
  }
  if (splitIndex === payload.input.length) return payload;
  if (options.assistantPrefill === 'strip') {
    return { ...payload, input: payload.input.slice(0, splitIndex) };
  }
  const converted = payload.input.slice(splitIndex).map(item =>
    openAIResponsesAssistantToUserMessage(item as Extract<OpenAIResponsesInputMessage<TText>, { role: 'assistant' }>));
  return { ...payload, input: [...payload.input.slice(0, splitIndex), ...converted] };
};

const toOpenAIResponsesContentArray = <TText extends TextValue>(
  role: OpenAIResponsesInputMessage<TText>['role'],
  content: TText | readonly unknown[],
): unknown[] => {
  if (Array.isArray(content)) return [...content];
  if (!isTextValue(content) || !isTextValueNonEmpty(content)) return [];
  return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }];
};

export const applyOpenAIResponsesMergeConsecutiveSameRole = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (!options.mergeConsecutiveSameRole || payload.input.length < 2) return payload;
  let mutated = false;
  const merged: CanonicalOpenAIResponsesInputItem<TText>[] = [];
  for (const item of payload.input) {
    const previous = merged.at(-1);
    if (
      previous?.type === 'message'
      && item.type === 'message'
      && previous.role === item.role
      && (previous.phase ?? null) === (item.phase ?? null)
    ) {
      mutated = true;
      const nextContent = isTextValue(previous.content) && isTextValue(item.content)
        ? joinTextValues(previous.content, item.content)
        : [
            ...toOpenAIResponsesContentArray(previous.role, previous.content),
            ...toOpenAIResponsesContentArray(item.role, item.content),
          ];
      const { id: _id, status: _status, ...restPrevious } = previous;
      merged[merged.length - 1] = {
        ...restPrevious,
        content: nextContent,
      } as OpenAIResponsesInputMessage<TText>;
    } else {
      merged.push(item);
    }
  }
  return mutated ? { ...payload, input: merged } : payload;
};

export const applyOpenAIResponsesMinMaxTokens = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  const clamped = clampMinMaxTokens(payload.max_output_tokens, options.minMaxTokens);
  return clamped === undefined ? payload : { ...payload, max_output_tokens: clamped };
};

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

// https://www.alibabacloud.com/help/en/model-studio/deep-thinking
export const applyOpenAIResponsesDisableThinkingStyle = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.openaiResponsesDisableThinkingStyle !== 'enable-thinking-false') return payload;
  if (payload.reasoning?.effort !== 'none') return payload;
  const { reasoning: _stripped, ...restPayload } = payload;
  return { ...restPayload, enable_thinking: false } as CanonicalOpenAIResponsesPayload<TText>;
};

export const forceOpenAIResponsesStoreFalse = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  options: UpstreamOptionValues,
): CanonicalOpenAIResponsesPayload<TText> => {
  if (options.openaiResponsesStore !== 'force-false') return payload;
  if (payload.store === false) return payload;
  return { ...payload, store: false };
};
