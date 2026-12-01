import { anthropicMessagesInputError } from '../../anthropic-messages/lib/errors.ts';
import { applyRulesToUpstreamAnthropicMessages } from '../../common/lib/alias-rules.ts';
import { anthropicMessagesCountTokensSpace } from '../lib/facts.ts';
import {
  applyAnthropicMessagesRoleCompatibility,
  disableAnthropicMessagesReasoningOnForcedToolChoice,
  normalizeAnthropicMessagesEmptyToolsToolChoice,
  prepareAnthropicMessagesWebSearchShimRequest,
  stripAnthropicMessagesBillingAttribution,
} from '../lib/shaping.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { UpstreamModelSnapshot, UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = anthropicMessagesCountTokensSpace;

export const prepareAnthropicMessagesCountTokens = defineStage({
  name: 'anthropicMessagesCountTokens.prepare',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessagesCountTokens'>>(),
    },
  },
  async execute(facts, scope) {
    const flags = facts.model.enabledFlags;
    let headers = facts['http.headers'];
    let payload: AnthropicMessagesCountTokensPayload = { ...facts.payload, model: facts.model.id };

    if (flags.includes('anthropic-messages-web-search-shim')) {
      const prepared = prepareAnthropicMessagesWebSearchShimRequest(payload);
      if (prepared.type !== 'ok') {
        return anthropicMessagesInputError({ message: prepared.message });
      }
      payload = prepared.payload;
    }

    if (flags.includes('strip-billing-attribution')) {
      const stripped = stripAnthropicMessagesBillingAttribution(payload, headers);
      payload = stripped.payload;
      headers = stripped.headers;
    }

    if (flags.includes('disable-reasoning-on-forced-tool-choice')) {
      payload = disableAnthropicMessagesReasoningOnForcedToolChoice(payload);
    }

    if (flags.includes('empty-tools-tool-choice-none')) {
      payload = normalizeAnthropicMessagesEmptyToolsToolChoice(payload);
    }

    payload = applyAnthropicMessagesRoleCompatibility(payload, flags);

    if (facts.aliasRules !== undefined) {
      payload = applyRulesToUpstreamAnthropicMessages(payload, facts.aliasRules);
    }

    return await scope.next({
      ...facts,
      'http.headers': headers,
      payload,
    });
  },
});
