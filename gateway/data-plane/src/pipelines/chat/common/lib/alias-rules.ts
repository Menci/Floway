// Immutable post-translate alias rule overlays. Each helper rebuilds only the
// modified top-level / nested paths so untouched subtrees share identity and
// frozen pipeline fact dictionaries remain untouched.

import type { AliasRules } from '@floway-dev/gateway-contracts';
import type { TextValue } from '@floway-dev/json-shared';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesThinkingDisplay,
} from '@floway-dev/protocols/anthropic-messages';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { OpenAIResponsesPayloadEx } from '@floway-dev/protocols/openai-responses';

const hasReasoning = (rules: AliasRules): rules is AliasRules & { reasoning: NonNullable<AliasRules['reasoning']> } =>
  rules.reasoning !== undefined;

export const applyRulesToOpenAIChatCompletions = <TText extends TextValue = string>(
  body: OpenAIChatCompletionsPayloadEx<TText>,
  rules: AliasRules,
): OpenAIChatCompletionsPayloadEx<TText> => {
  const effort = hasReasoning(rules) ? rules.reasoning.effort : undefined;
  const { verbosity, serviceTier } = rules;
  if (effort === undefined && verbosity === undefined && serviceTier === undefined) return body;
  return {
    ...body,
    ...(effort !== undefined ? { reasoning_effort: effort } : {}),
    ...(verbosity !== undefined ? { verbosity } : {}),
    ...(serviceTier !== undefined ? { service_tier: serviceTier } : {}),
  };
};

export const applyRulesToOpenAIResponses = <TPayload extends Pick<OpenAIResponsesPayloadEx, 'reasoning' | 'text' | 'service_tier'>>(
  body: TPayload,
  rules: AliasRules,
): Omit<TPayload, 'reasoning' | 'text' | 'service_tier'> & Pick<OpenAIResponsesPayloadEx, 'reasoning' | 'text' | 'service_tier'> => {
  const effort = hasReasoning(rules) ? rules.reasoning.effort : undefined;
  const summary = hasReasoning(rules) ? rules.reasoning.summary : undefined;
  const { verbosity, serviceTier } = rules;
  if (effort === undefined && summary === undefined && verbosity === undefined && serviceTier === undefined) return body;
  return {
    ...body,
    ...(effort !== undefined || summary !== undefined
      ? {
          reasoning: {
            ...body.reasoning,
            ...(effort !== undefined ? { effort } : {}),
            ...(summary !== undefined ? { summary } : {}),
          },
        }
      : {}),
    ...(verbosity !== undefined ? { text: { ...body.text, verbosity } } : {}),
    ...(serviceTier !== undefined ? { service_tier: serviceTier } : {}),
  };
};

// Collapse OpenAI-style summary presets onto Anthropic's structured
// `thinking.display` enumeration: `concise`/`detailed` collapse to
// `summarized`; `omitted` stays `omitted`; `auto` leaves Anthropic's default.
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

export const applyRulesToAnthropicMessages = <TText extends TextValue = string>(
  body: AnthropicMessagesPayload<TText>,
  rules: AliasRules,
): AnthropicMessagesPayload<TText> => {
  let next: AnthropicMessagesPayload<TText> = body;
  if (hasReasoning(rules)) {
    const { effort, budget_tokens, adaptive, summary } = rules.reasoning;
    if (effort !== undefined) {
      if (effort.toLowerCase() === 'none') {
        const { effort: _droppedEffort, ...restOutputConfig } = next.output_config ?? {};
        const { output_config: _droppedOutputConfig, ...restBody } = next;
        next = {
          ...restBody,
          thinking: { type: 'disabled' },
          ...(Object.keys(restOutputConfig).length > 0 ? { output_config: restOutputConfig } : {}),
        };
      } else {
        next = { ...next, output_config: { ...next.output_config, effort } };
      }
    }
    const display = summary !== undefined ? mapSummaryToAnthropicMessagesDisplay(summary) : undefined;
    const displayPart = display !== undefined ? { display } : {};
    if (adaptive === true) {
      // Adaptive auto-determines the budget; omit any client-set `budget_tokens`.
      const priorThinking = next.thinking?.type === 'enabled'
        ? (next.thinking.display === undefined ? {} : { display: next.thinking.display })
        : next.thinking;
      next = { ...next, thinking: { ...priorThinking, type: 'adaptive', ...displayPart } };
    } else if (budget_tokens !== undefined) {
      next = { ...next, thinking: { ...next.thinking, type: 'enabled', budget_tokens, ...displayPart } };
    } else if (display !== undefined && (next.thinking?.type === 'enabled' || next.thinking?.type === 'adaptive')) {
      next = { ...next, thinking: { ...next.thinking, ...displayPart } };
    }
  }
  if (rules.serviceTier !== undefined) {
    // Floway maps both accelerated-lane aliases to native Messages Fast Mode,
    // clearing the sibling lane field so the two cannot conflict.
    if (isFastServiceTier(rules.serviceTier)) {
      const { service_tier: _droppedTier, ...withoutTier } = next;
      next = { ...withoutTier, speed: 'fast' };
    } else {
      const { speed: _droppedSpeed, ...withoutSpeed } = next;
      next = { ...withoutSpeed, service_tier: rules.serviceTier };
    }
  }
  return next;
};

// Gemini names its reasoning levels on `thinkingConfig.thinkingLevel` in the
// uppercase spelling its wire uses. `none` disables thinking with a zero budget.
// https://ai.google.dev/api/generate-content#ThinkingConfig
const GEMINI_GENERATE_CONTENT_THINKING_LEVELS = new Map<string, string>([
  ['minimal', 'MINIMAL'],
  ['low', 'LOW'],
  ['medium', 'MEDIUM'],
  ['high', 'HIGH'],
  ['xhigh', 'XHIGH'],
]);

export const applyRulesToGeminiGenerateContent = <TText extends TextValue = string>(
  body: GeminiGenerateContentPayload<TText>,
  rules: AliasRules,
): GeminiGenerateContentPayload<TText> => {
  let next: GeminiGenerateContentPayload<TText> = body;
  if (hasReasoning(rules)) {
    const { effort, budget_tokens } = rules.reasoning;
    const existingThinking = next.generationConfig?.thinkingConfig ?? {};
    let thinkingConfig: NonNullable<NonNullable<GeminiGenerateContentPayload['generationConfig']>['thinkingConfig']> = {
      ...existingThinking,
    };
    // A level and a budget cannot be stated together, so each replaces the other.
    if (effort !== undefined) {
      const { thinkingBudget: _droppedBudget, ...withoutBudget } = thinkingConfig;
      if (effort.toLowerCase() === 'none') {
        const { thinkingLevel: _droppedLevel, ...withoutLevel } = withoutBudget;
        thinkingConfig = { ...withoutLevel, thinkingBudget: 0 };
      } else {
        thinkingConfig = {
          ...withoutBudget,
          thinkingLevel: GEMINI_GENERATE_CONTENT_THINKING_LEVELS.get(effort.toLowerCase()) ?? effort,
        };
      }
    }
    if (budget_tokens !== undefined) {
      const { thinkingLevel: _droppedLevel, ...withoutLevel } = thinkingConfig;
      thinkingConfig = { ...withoutLevel, thinkingBudget: budget_tokens };
    }
    next = {
      ...next,
      generationConfig: { ...next.generationConfig, thinkingConfig },
    };
  }
  if (rules.serviceTier !== undefined) {
    // Gemini's ServiceTier enum knows `priority` but rejects our `fast` alias.
    // https://ai.google.dev/api/generate-content#ServiceTier
    next = {
      ...next,
      serviceTier: isFastServiceTier(rules.serviceTier) ? FAST_SERVICE_TIER : rules.serviceTier,
    };
  }
  return next;
};
