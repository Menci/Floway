import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { chatTargetPicker } from '../../common/lib/target-picker.ts';
import { filterHeaders, getHeader, type HttpHeaders } from '@floway-dev/http';
import {
  parseAnthropicBetaHeader,
  type AnthropicMessagesPayload,
  type AnthropicMessagesThinkingDisplay,
} from '@floway-dev/protocols/anthropic-messages';
import { isFastServiceTier, isJsonObject, type AliasRules } from '@floway-dev/protocols/common';
import type { AnthropicMessagesRequestPayload, FlagId } from '@floway-dev/upstream';

export const anthropicMessagesGenerateTarget = chatTargetPicker([
  'anthropicMessages',
  'openaiResponses',
  'openaiChatCompletions',
  'geminiGenerateContent',
]);

export const anthropicMessagesCountTokensTarget = chatTargetPicker([
  'anthropicMessages',
  'geminiGenerateContent',
]);

const BILLING_HEADER_LINE_RE = /x-anthropic-billing-header[^\n]*/g;
const CCH_HASH_RE = /cch=[0-9a-f]{5,};?/gi;
// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';

const stripBillingText = (text: string): string =>
  text.replace(BILLING_HEADER_LINE_RE, '').replace(CCH_HASH_RE, '').trim();

export const stripAnthropicBillingAttribution = (
  payload: AnthropicMessagesRequestPayload,
  enabledFlags: readonly FlagId[],
): AnthropicMessagesRequestPayload => {
  if (!enabledFlags.includes('strip-billing-attribution')) return payload;

  const anthropicBeta = payload.anthropicBeta.filter(beta => beta !== CLAUDE_CODE_BETA);
  const { body } = payload;

  let nextBody = body;
  if (typeof body.system === 'string') {
    const system = stripBillingText(body.system);
    const { system: _system, ...rest } = body;
    nextBody = system.length > 0 ? { ...rest, system } : rest;
  } else if (Array.isArray(body.system)) {
    const system = body.system
      .map(block => ({ ...block, text: stripBillingText(block.text) }))
      .filter(block => block.text.length > 0);
    const { system: _system, ...rest } = body;
    nextBody = system.length > 0 ? { ...rest, system } : rest;
  }

  return { body: nextBody, anthropicBeta };
};

export const disableAnthropicMessagesReasoningOnForcedToolChoice = (
  body: AnthropicMessagesPayload,
  enabledFlags: readonly FlagId[],
): AnthropicMessagesPayload => {
  if (!enabledFlags.includes('disable-reasoning-on-forced-tool-choice')) return body;
  const type = body.tool_choice?.type;
  if (type !== 'tool' && type !== 'any') return body;

  const { output_config: outputConfig, ...rest } = body;
  const next: AnthropicMessagesPayload = { ...rest, thinking: { type: 'disabled' as const } };
  if (outputConfig) {
    const { effort: _effort, ...remaining } = outputConfig;
    if (Object.keys(remaining).length > 0) next.output_config = remaining;
  }
  return next;
};

export const normalizeAnthropicMessagesEmptyToolsToolChoice = (
  body: AnthropicMessagesPayload,
  enabledFlags: readonly FlagId[],
): AnthropicMessagesPayload => {
  if (!enabledFlags.includes('empty-tools-tool-choice-none')) return body;
  if (!Array.isArray(body.tools) || body.tools.length !== 0) return body;
  return { ...body, tool_choice: { type: 'none' } };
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

export const applyRulesToUpstreamAnthropicMessages = (
  body: AnthropicMessagesPayload,
  rules: AliasRules | undefined,
): AnthropicMessagesPayload => {
  if (rules === undefined) return body;
  let next: AnthropicMessagesPayload = { ...body };

  if (rules.reasoning !== undefined) {
    const { effort, budget_tokens: budgetTokens, adaptive, summary } = rules.reasoning;
    if (effort !== undefined) {
      next = { ...next, output_config: { ...next.output_config, effort } };
    }
    const display = summary !== undefined ? mapSummaryToAnthropicMessagesDisplay(summary) : undefined;
    const displayPart = display !== undefined ? { display } : {};
    if (adaptive === true) {
      const priorThinking = next.thinking?.type === 'enabled'
        ? next.thinking.display === undefined ? {} : { display: next.thinking.display }
        : next.thinking;
      next = { ...next, thinking: { ...priorThinking, type: 'adaptive', ...displayPart } };
    } else if (budgetTokens !== undefined) {
      next = { ...next, thinking: { ...next.thinking, type: 'enabled', budget_tokens: budgetTokens, ...displayPart } };
    } else if (display !== undefined && (next.thinking?.type === 'enabled' || next.thinking?.type === 'adaptive')) {
      next = { ...next, thinking: { ...next.thinking, ...displayPart } };
    }
  }

  if (rules.serviceTier !== undefined) {
    if (isFastServiceTier(rules.serviceTier)) {
      const { service_tier: _tier, ...rest } = next;
      next = { ...rest, speed: 'fast' };
    } else {
      const { speed: _speed, ...rest } = next;
      next = { ...rest, service_tier: rules.serviceTier };
    }
  }

  return next;
};

export type ParseAnthropicHttpPayloadResult =
  | {
    readonly ok: true;
    readonly payload: AnthropicMessagesRequestPayload;
    readonly strippedHeaders: HttpHeaders;
  }
  | {
    readonly ok: false;
    readonly message: string;
    readonly param?: string;
  };

export const parseAnthropicHttpPayload = (
  rawBody: Uint8Array | null,
  headers: HttpHeaders,
): ParseAnthropicHttpPayloadResult => {
  if (rawBody === null || rawBody.byteLength === 0) {
    return { ok: false, message: 'Request body must be valid JSON.' };
  }

  const parsed = parseJsonBytes(rawBody, { preserveRawNumbers: true });
  if (!parsed.ok) {
    return { ok: false, message: `Request body must be valid JSON: ${parsed.message}` };
  }
  if (!isJsonObject(parsed.value)) {
    return { ok: false, message: 'Request body must be a JSON object.' };
  }

  const record = parsed.value;
  const betaParam = Object.hasOwn(record, 'anthropic_beta')
    ? 'anthropic_beta'
    : Object.hasOwn(record, 'betas')
      ? 'betas'
      : null;
  if (betaParam !== null) {
    return {
      ok: false,
      param: betaParam,
      message: `${betaParam} in the Anthropic Messages request body is not supported; send Anthropic beta flags with the anthropic-beta HTTP header.`,
    };
  }

  if (typeof record.model !== 'string' || record.model.length === 0) {
    return { ok: false, param: 'model', message: 'Request body must include a non-empty string model.' };
  }

  if (!Array.isArray(record.messages)) {
    return { ok: false, param: 'messages', message: 'Request body must include a messages array.' };
  }

  const anthropicBeta = parseAnthropicBetaHeader(getHeader(headers, 'anthropic-beta') ?? null);
  const strippedHeaders = filterHeaders(headers, name => name.toLowerCase() !== 'anthropic-beta');

  return {
    ok: true,
    payload: {
      body: record as unknown as AnthropicMessagesPayload,
      anthropicBeta,
    },
    strippedHeaders,
  };
};
