import { chatFactsFor } from '../../common/facts.ts';
import type { HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = chatFactsFor<'anthropicMessages'>();

// Claude Code's rotating billing hash defeats prompt-cache reuse elsewhere.
// https://platform.claude.com/docs/en/about-claude/api-credits-for-subscribers#what-the-credits-cover
const stripText = (text: string): string =>
  text.replace(/x-anthropic-billing-header[^\n]*/g, '').replace(/cch=[0-9a-f]{5,};?/gi, '').trim();

// https://github.com/decolua/9router/issues/4739
const CLAUDE_CODE_BETA = 'claude-code-20250219';

export const stripAnthropicMessagesBillingAttribution = (
  payload: AnthropicMessagesPayload,
  headers: HttpHeaders,
): { readonly payload: AnthropicMessagesPayload; readonly headers: HttpHeaders } => {
  const nextHeaders = headers.flatMap(([name, value]): HttpHeaders => {
    if (name.toLowerCase() !== 'anthropic-beta' || typeof value !== 'string') return [[name, value]];
    const betas = value.split(',').map(beta => beta.trim()).filter(beta => beta !== CLAUDE_CODE_BETA && beta !== '');
    return betas.length === 0 ? [] : [[name, betas.join(',')]];
  });

  if (typeof payload.system === 'string') {
    const system = stripText(payload.system);
    const { system: _system, ...rest } = payload;
    const cleanPayload: AnthropicMessagesPayload = system.length > 0 ? { ...rest, system } : rest;
    return { payload: cleanPayload, headers: nextHeaders };
  }
  if (Array.isArray(payload.system)) {
    const system = payload.system
      .map(block => ({ ...block, text: stripText(block.text) }))
      .filter(block => block.text.length > 0);
    const { system: _system, ...rest } = payload;
    const cleanPayload: AnthropicMessagesPayload = system.length > 0 ? { ...rest, system } : rest;
    return { payload: cleanPayload, headers: nextHeaders };
  }
  return { payload, headers: nextHeaders };
};

export const stripAnthropicMessagesBilling = defineStage({
  name: 'anthropicMessages.strip-billing-attribution',
  through: {
    request: {
      needs: {
        payload: required<AnthropicMessagesPayload>(),
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: {
        payload: required<AnthropicMessagesPayload>(),
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  execute: (facts, scope) => {
    if (!facts.model.enabledFlags.includes('strip-billing-attribution')) {
      return scope.next(facts);
    }
    const { payload, headers } = stripAnthropicMessagesBillingAttribution(facts.payload, facts['http.headers']);
    return scope.next({ ...facts, payload, 'http.headers': headers });
  },
});
