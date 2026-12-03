import type {
  AnthropicMessagesAssistantMessage,
  AnthropicMessagesMessage,
  AnthropicMessagesPayload,
  AnthropicMessagesSystemMessage,
  AnthropicMessagesThinkingDisplay,
} from '@floway-dev/protocols/anthropic-messages';
import { FAST_SERVICE_TIER, isFastServiceTier, type AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIChatCompletionsMessage,
  OpenAIChatCompletionsPayloadEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { FlagId } from '@floway-dev/upstream';

// --- Role compatibility shaping ---

const ANTHROPIC_SERVER_TOOL_RESULT_TYPES = new Set([
  'advisor_tool_result',
  'bash_code_execution_tool_result',
  'code_execution_tool_result',
  'text_editor_code_execution_tool_result',
  'tool_search_tool_result',
  'web_fetch_tool_result',
  'web_search_tool_result',
]);

const isDirectiveOnlySystemMessage = (message: AnthropicMessagesSystemMessage): boolean =>
  Array.isArray(message.content) && message.content.length === 0 && message.output_config != null;

const assistantEndsWithServerToolResult = (
  message: AnthropicMessagesMessage | undefined,
): message is AnthropicMessagesAssistantMessage => {
  if (message?.role !== 'assistant' || !Array.isArray(message.content)) return false;
  const lastBlock = message.content.at(-1);
  return lastBlock !== undefined && ANTHROPIC_SERVER_TOOL_RESULT_TYPES.has(lastBlock.type);
};

// https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages#limitations
const disallowedContentSystemMessageIndexes = (messages: readonly AnthropicMessagesMessage[]): ReadonlySet<number> => {
  const invalid = new Set<number>();

  for (let start = 0; start < messages.length;) {
    if (messages[start]?.role !== 'system') {
      start++;
      continue;
    }

    let end = start + 1;
    while (messages[end]?.role === 'system') end++;
    const group = messages.slice(start, end) as AnthropicMessagesSystemMessage[];
    const contentIndexes = group.flatMap((message, offset) =>
      isDirectiveOnlySystemMessage(message) ? [] : [start + offset]);
    if (contentIndexes.length > 0) {
      const previous = messages[start - 1];
      const next = messages[end];
      const validPrevious = previous?.role === 'user' || assistantEndsWithServerToolResult(previous);
      const validNext = next === undefined || next.role === 'assistant';
      if (!validPrevious || !validNext) {
        for (const index of contentIndexes) invalid.add(index);
      }
    }
    start = end;
  }

  return invalid;
};

export const applyAnthropicMessagesRoleCompatibility = (
  payload: AnthropicMessagesPayload,
  enabledFlags: readonly FlagId[],
): AnthropicMessagesPayload => {
  const rewriteInlineSystem = enabledFlags.includes('rewrite-mid-conv-system-to-user');
  const rewriteDisallowedSystem = enabledFlags.includes('rewrite-disallowed-mid-conv-system-to-user');
  if (!rewriteInlineSystem && !rewriteDisallowedSystem) return payload;

  const { messages } = payload;
  const disallowedIndexes = !rewriteInlineSystem && rewriteDisallowedSystem
    ? disallowedContentSystemMessageIndexes(messages)
    : undefined;
  let changed = false;
  const rewritten = messages.map((message, index): AnthropicMessagesMessage => {
    if (message.role === 'system' && (rewriteInlineSystem || disallowedIndexes?.has(index))) {
      changed = true;
      return { role: 'user', content: message.content };
    }
    return message;
  });

  return changed ? { ...payload, messages: rewritten } : payload;
};

export const applyOpenAIChatCompletionsRoleCompatibility = (
  payload: OpenAIChatCompletionsPayloadEx,
  enabledFlags: readonly FlagId[],
): OpenAIChatCompletionsPayloadEx => {
  const rewriteSystemToDeveloper = enabledFlags.includes('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = enabledFlags.includes('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = enabledFlags.includes('rewrite-mid-conv-system-to-user');
  if (!rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) {
    return payload;
  }

  let crossedLeadingSystemRun = false;
  let changed = false;
  const rewritten = payload.messages.map((message): OpenAIChatCompletionsMessage => {
    let mapped = message;
    if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
    if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
    if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    if (mapped !== message) changed = true;
    return mapped;
  });

  return changed ? { ...payload, messages: rewritten } : payload;
};

export const applyOpenAIResponsesRoleCompatibility = (
  payload: CanonicalOpenAIResponsesPayload,
  enabledFlags: readonly FlagId[],
): CanonicalOpenAIResponsesPayload => {
  const rewriteSystemToDeveloper = enabledFlags.includes('rewrite-system-to-developer');
  const rewriteDeveloperToSystem = enabledFlags.includes('rewrite-developer-to-system');
  const rewriteMidConvSystemToUser = enabledFlags.includes('rewrite-mid-conv-system-to-user');
  if (!rewriteSystemToDeveloper && !rewriteDeveloperToSystem && !rewriteMidConvSystemToUser) {
    return payload;
  }

  let crossedLeadingSystemRun = false;
  let changed = false;
  const rewritten = payload.input.map((item): CanonicalOpenAIResponsesInputItem => {
    if (item.type !== 'message') {
      crossedLeadingSystemRun = true;
      return item;
    }
    let mapped = item;
    if (rewriteSystemToDeveloper && mapped.role === 'system') mapped = { ...mapped, role: 'developer' };
    if (rewriteDeveloperToSystem && mapped.role === 'developer') mapped = { ...mapped, role: 'system' };
    if (!crossedLeadingSystemRun && mapped.role !== 'system') crossedLeadingSystemRun = true;
    if (rewriteMidConvSystemToUser && crossedLeadingSystemRun && mapped.role === 'system') {
      mapped = { ...mapped, role: 'user' };
    }
    if (mapped !== item) changed = true;
    return mapped;
  });

  return changed ? { ...payload, input: rewritten } : payload;
};

// --- Immutable alias rule overlays (post-translation, per target protocol) ---

const hasReasoning = (rules: AliasRules): rules is AliasRules & { reasoning: NonNullable<AliasRules['reasoning']> } =>
  rules.reasoning !== undefined;

export const applyAliasRulesToOpenAIChatCompletions = (
  body: OpenAIChatCompletionsPayloadEx,
  rules: AliasRules,
): OpenAIChatCompletionsPayloadEx => {
  const patch: Partial<OpenAIChatCompletionsPayloadEx> = {};
  let changed = false;
  if (hasReasoning(rules) && rules.reasoning.effort !== undefined) {
    patch.reasoning_effort = rules.reasoning.effort;
    changed = true;
  }
  if (rules.verbosity !== undefined) {
    patch.verbosity = rules.verbosity;
    changed = true;
  }
  if (rules.serviceTier !== undefined) {
    patch.service_tier = rules.serviceTier;
    changed = true;
  }
  return changed ? { ...body, ...patch } : body;
};

export const applyAliasRulesToOpenAIResponses = (
  body: CanonicalOpenAIResponsesPayload,
  rules: AliasRules,
): CanonicalOpenAIResponsesPayload => {
  const patch: Partial<CanonicalOpenAIResponsesPayload> = {};
  let changed = false;
  if (hasReasoning(rules)) {
    const { effort, summary } = rules.reasoning;
    if (effort !== undefined || summary !== undefined) {
      patch.reasoning = {
        ...(body.reasoning ?? {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
      changed = true;
    }
  }
  if (rules.verbosity !== undefined) {
    patch.text = { ...body.text, verbosity: rules.verbosity };
    changed = true;
  }
  if (rules.serviceTier !== undefined) {
    patch.service_tier = rules.serviceTier;
    changed = true;
  }
  return changed ? { ...body, ...patch } : body;
};

const mapSummaryToAnthropicMessagesDisplay = (summary: string): AnthropicMessagesThinkingDisplay | undefined => {
  switch (summary) {
  case 'concise':
  case 'detailed':
    return 'summarized';
  case 'omitted':
    return 'omitted';
  case 'auto':
    return undefined;
  default:
    return summary as AnthropicMessagesThinkingDisplay;
  }
};

export const applyAliasRulesToAnthropicMessages = (
  body: AnthropicMessagesPayload,
  rules: AliasRules,
): AnthropicMessagesPayload => {
  let next: AnthropicMessagesPayload = body;
  const ensureCopy = (): AnthropicMessagesPayload => {
    if (next === body) next = { ...body };
    return next;
  };

  if (hasReasoning(rules)) {
    const { effort, budget_tokens, adaptive, summary } = rules.reasoning;
    if (effort !== undefined) {
      ensureCopy().output_config = { ...next.output_config, effort };
    }
    const display = summary !== undefined ? mapSummaryToAnthropicMessagesDisplay(summary) : undefined;
    const displayPart = display !== undefined ? { display } : {};
    if (adaptive === true) {
      const priorThinking = next.thinking?.type === 'enabled'
        ? next.thinking.display === undefined ? {} : { display: next.thinking.display }
        : next.thinking;
      ensureCopy().thinking = { ...priorThinking, type: 'adaptive', ...displayPart };
    } else if (budget_tokens !== undefined) {
      ensureCopy().thinking = { ...next.thinking, type: 'enabled', budget_tokens, ...displayPart };
    } else if (display !== undefined && (next.thinking?.type === 'enabled' || next.thinking?.type === 'adaptive')) {
      ensureCopy().thinking = { ...next.thinking, ...displayPart };
    }
  }

  if (rules.serviceTier !== undefined) {
    const target = ensureCopy();
    if (isFastServiceTier(rules.serviceTier)) {
      target.speed = 'fast';
      delete target.service_tier;
    } else {
      target.service_tier = rules.serviceTier;
      delete target.speed;
    }
  }

  return next;
};

// https://ai.google.dev/api/generate-content#ThinkingConfig
const GEMINI_GENERATE_CONTENT_THINKING_LEVELS = new Map<string, string>([
  ['minimal', 'MINIMAL'],
  ['low', 'LOW'],
  ['medium', 'MEDIUM'],
  ['high', 'HIGH'],
  ['xhigh', 'XHIGH'],
]);

export const applyAliasRulesToGeminiGenerateContent = (
  body: GeminiGenerateContentPayload,
  rules: AliasRules,
): GeminiGenerateContentPayload => {
  let next: GeminiGenerateContentPayload = body;
  const ensureCopy = (): GeminiGenerateContentPayload => {
    if (next === body) next = { ...body };
    return next;
  };

  if (hasReasoning(rules)) {
    const { effort, budget_tokens } = rules.reasoning;
    const thinkingConfig: NonNullable<NonNullable<GeminiGenerateContentPayload['generationConfig']>['thinkingConfig']> = {
      ...next.generationConfig?.thinkingConfig,
    };
    if (effort !== undefined) {
      delete thinkingConfig.thinkingBudget;
      if (effort.toLowerCase() === 'none') {
        delete thinkingConfig.thinkingLevel;
        thinkingConfig.thinkingBudget = 0;
      } else {
        thinkingConfig.thinkingLevel = GEMINI_GENERATE_CONTENT_THINKING_LEVELS.get(effort.toLowerCase()) ?? effort;
      }
    }
    if (budget_tokens !== undefined) {
      delete thinkingConfig.thinkingLevel;
      thinkingConfig.thinkingBudget = budget_tokens;
    }
    ensureCopy().generationConfig = { ...next.generationConfig, thinkingConfig };
  }

  if (rules.serviceTier !== undefined) {
    // Gemini's ServiceTier enum knows `priority` but rejects our `fast` alias.
    // https://ai.google.dev/api/generate-content#ServiceTier
    ensureCopy().serviceTier = isFastServiceTier(rules.serviceTier) ? FAST_SERVICE_TIER : rules.serviceTier;
  }

  return next;
};
