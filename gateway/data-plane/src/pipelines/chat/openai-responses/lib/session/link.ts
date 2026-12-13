import { isOpenAIResponsesCompactShimItem } from '../compact.ts';
import { hostedToolShimWillActivate } from '../hosted-tools.ts';
import { openaiResponsesTargetPicker } from '../shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { StoredOpenAIResponsesUpstreamLink } from '@floway-dev/gateway-repo';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import { hasOpenAIResponsesCustomToolSurface } from '@floway-dev/translate/lowering';
import {
  computeUpstreamResponsesSessionKey,
  upstreamRegistry,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const candidateMatchesLink = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  link: StoredOpenAIResponsesUpstreamLink,
  prefixHashKey: PolyHashKey,
): boolean => {
  if (upstream.id !== link.upstreamId) return false;
  if (model.upstreamModelId !== link.upstreamModelId) return false;
  if (openaiResponsesTargetPicker.pick(model.endpoints) !== 'openaiResponses') return false;
  const registration = upstreamRegistry.get(upstream.kind);
  const policy = registration.openaiResponsesSessionPolicy;
  if (policy === undefined) return false;
  if (policy.resolveRetentionSeconds(upstream, model) <= 0) return false;
  const scopeKey = policy.resolveScopeKey(upstream);
  return computeUpstreamResponsesSessionKey(prefixHashKey, scopeKey) === link.upstreamSessionKey;
};

export const canUseOpenAIResponsesUpstreamLink = (options: {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly link: StoredOpenAIResponsesUpstreamLink;
  readonly prefixHashKey: PolyHashKey;
}): boolean => {
  const { upstream, model, payload, link, prefixHashKey } = options;
  if (!candidateMatchesLink(upstream, model, link, prefixHashKey)) return false;
  if (payload.input.some(isOpenAIResponsesCompactShimItem)) return false;
  if (hostedToolShimWillActivate(payload, model.options)) return false;
  if (model.options.openaiResponsesCustomTools === 'shim' && hasOpenAIResponsesCustomToolSurface(payload)) return false;
  return true;
};

export const prioritizeOpenAIResponsesLinkedCandidates = (
  candidates: readonly GatewayModelCandidate[],
  link: StoredOpenAIResponsesUpstreamLink,
  prefixHashKey: PolyHashKey,
): readonly GatewayModelCandidate[] => {
  if (candidates.length <= 1) return candidates;
  const exactMatches: GatewayModelCandidate[] = [];
  const rest: GatewayModelCandidate[] = [];
  for (const candidate of candidates) {
    if (candidateMatchesLink(candidate.upstream, candidate.model, link, prefixHashKey)) {
      exactMatches.push(candidate);
    } else {
      rest.push(candidate);
    }
  }
  if (exactMatches.length === 0) return candidates;
  return [...exactMatches, ...rest];
};
