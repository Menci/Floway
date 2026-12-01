import { rewriteOpenAIResponsesRoles } from '../../openai-responses/lib/items/roles.ts';
import { openAIResponsesUnresolvedNamespaces } from '../../openai-responses/lib/items/unresolved-namespace.ts';
import { compactGenerationPayload, openaiResponsesCompactSpace } from '../lib/facts.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  toCompactPayloadShape,
  type CanonicalOpenAIResponsesCompactPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

export const normalizeOpenAIResponsesCompactRequest = defineStage({
  name: 'openaiResponsesCompact.normalize-request',
  through: {
    request: {
      needs: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      consumes: [],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { model, aliasRules, payload } = facts;
    const flags = model.enabledFlags;
    const withNamespaces = flags.includes('openai-responses-null-unresolved-function-call-namespace')
      ? openAIResponsesUnresolvedNamespaces(compactGenerationPayload(payload))
      : payload.input;
    const request: CanonicalOpenAIResponsesCompactPayload = {
      ...toCompactPayloadShape(payload),
      model: payload.model,
      input: rewriteOpenAIResponsesRoles(withNamespaces, flags),
      ...(aliasRules?.serviceTier === undefined ? {} : { service_tier: aliasRules.serviceTier }),
    };
    if (flags.includes('strip-prompt-cache-key')) {
      delete request.prompt_cache_key;
    }
    return await scope.next({ ...facts, payload: request });
  },
});
