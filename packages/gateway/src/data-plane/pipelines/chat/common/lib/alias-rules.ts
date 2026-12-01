import type { AnthropicMessagesPayload, AnthropicMessagesThinkingDisplay } from '@floway-dev/protocols/anthropic-messages';
import { FAST_SERVICE_TIER, isFastServiceTier, type AliasRules } from '@floway-dev/protocols/common';
import type { GeminiGenerateContentPayload } from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

const hasReasoning = (rules: AliasRules): rules is AliasRules & { reasoning: NonNullable<AliasRules['reasoning']> } =>
  rules.reasoning !== undefined;

export const applyRulesToUpstreamOpenAIChatCompletions = (
  body: OpenAIChatCompletionsPayloadEx,
  rules: AliasRules,
): OpenAIChatCompletionsPayloadEx => {
  let next: OpenAIChatCompletionsPayloadEx = body;
  const ensureCopy = (): OpenAIChatCompletionsPayloadEx => {
    if (next === body) next = { ...body };
    return next;
  };
  if (hasReasoning(rules) && rules.reasoning.effort !== undefined) {
    ensureCopy().reasoning_effort = rules.reasoning.effort;
  }
  if (rules.verbosity !== undefined) {
    ensureCopy().verbosity = rules.verbosity;
  }
  if (rules.serviceTier !== undefined) {
    ensureCopy().service_tier = rules.serviceTier;
  }
  return next;
};

export const applyRulesToUpstreamOpenAIResponses = (
  body: CanonicalOpenAIResponsesPayload,
  rules: AliasRules,
): CanonicalOpenAIResponsesPayload => {
  let next: CanonicalOpenAIResponsesPayload = body;
  const ensureCopy = (): CanonicalOpenAIResponsesPayload => {
    if (next === body) next = { ...body };
    return next;
  };
  if (hasReasoning(rules)) {
    const { effort, summary } = rules.reasoning;
    if (effort !== undefined || summary !== undefined) {
      const existing = body.reasoning ?? {};
      ensureCopy().reasoning = {
        ...existing,
        ...(effort !== undefined ? { effort } : {}),
        ...(summary !== undefined ? { summary } : {}),
      };
    }
  }
  if (rules.verbosity !== undefined) {
    ensureCopy().text = { ...body.text, verbosity: rules.verbosity };
  }
  if (rules.serviceTier !== undefined) {
    ensureCopy().service_tier = rules.serviceTier;
  }
  return next;
};

// Collapse OpenAI-style summary presets onto Anthropic's structured
// `thinking.display` enumeration; unknown operator values travel verbatim.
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

export const applyRulesToUpstreamAnthropicMessages = <
  Payload extends Pick<AnthropicMessagesPayload, 'output_config' | 'thinking' | 'speed' | 'service_tier'>,
>(
  body: Payload,
  rules: AliasRules,
): Payload => {
  let next: Payload = body;
  const ensureCopy = (): Payload => {
    if (next === body) next = { ...body };
    return next;
  };
  if (hasReasoning(rules)) {
    const { effort, budget_tokens, adaptive, summary } = rules.reasoning;
    if (effort !== undefined) {
      ensureCopy().output_config = { ...body.output_config, effort };
    }
    const display = summary !== undefined ? mapSummaryToAnthropicMessagesDisplay(summary) : undefined;
    const displayPart = display !== undefined ? { display } : {};
    if (adaptive === true) {
      const priorThinking = body.thinking?.type === 'enabled'
        ? body.thinking.display === undefined ? {} : { display: body.thinking.display }
        : body.thinking;
      ensureCopy().thinking = { ...priorThinking, type: 'adaptive', ...displayPart };
    } else if (budget_tokens !== undefined) {
      ensureCopy().thinking = { ...body.thinking, type: 'enabled', budget_tokens, ...displayPart };
    } else if (display !== undefined && (body.thinking?.type === 'enabled' || body.thinking?.type === 'adaptive')) {
      ensureCopy().thinking = { ...body.thinking, ...displayPart };
    }
  }
  if (rules.serviceTier !== undefined) {
    const copy = ensureCopy();
    if (isFastServiceTier(rules.serviceTier)) {
      copy.speed = 'fast';
      delete copy.service_tier;
    } else {
      copy.service_tier = rules.serviceTier;
      delete copy.speed;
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

export const applyRulesToUpstreamGeminiGenerateContent = (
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
      ...body.generationConfig?.thinkingConfig,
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
    ensureCopy().generationConfig = { ...body.generationConfig, thinkingConfig };
  }
  if (rules.serviceTier !== undefined) {
    // https://ai.google.dev/api/generate-content#ServiceTier
    ensureCopy().serviceTier = isFastServiceTier(rules.serviceTier) ? FAST_SERVICE_TIER : rules.serviceTier;
  }
  return next;
};
