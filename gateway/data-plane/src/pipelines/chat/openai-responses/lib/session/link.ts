import type { GatewayServices } from '../../../../common/index.ts';
import { affinityCodecFor } from '../../../common/index.ts';
import { selectAffinityCandidates } from '../../../common/lib/affinity.ts';
import { hostedToolShimWillActivate } from '../../stages/run-hosted-tools/index.ts';
import { unwrapOpenAIResponsesAffinity } from '../affinity.ts';
import { isOpenAIResponsesCompactShimItem } from '../compact.ts';
import {
  openaiResponsesRoutingUnavailableError,
  sessionErrorToOperationError,
} from '../errors.ts';
import { openaiResponsesTargetPicker } from '../shape.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { StoredResponsesUpstreamLink } from '@floway-dev/gateway-repo';
import { defineSpace, type Err } from '@floway-dev/pipeline';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import type { TextValue } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  computeUpstreamResponsesSessionKey,
  upstreamRegistry,
  type OperationError,
  type ProtocolError,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// Pure immutable data carried in pipeline space when a turn's
// `previous_response_id` matched a live responses upstream link and
// historical items have not yet been loaded.
export interface DeferredOpenAIResponsesHistory {
  readonly previousResponseId: string;
  readonly link: StoredResponsesUpstreamLink;
}

export const openaiResponsesSessionSpace = defineSpace<
  {
    readonly 'openaiResponses.stateful.deferredHistory': DeferredOpenAIResponsesHistory;
  },
  Record<never, never>
>();

const candidateMatchesLink = (
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  link: StoredResponsesUpstreamLink,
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
  readonly link: StoredResponsesUpstreamLink;
  readonly prefixHashKey: PolyHashKey;
}): boolean => {
  const { upstream, model, payload, link, prefixHashKey } = options;
  if (payload.background === true || payload.truncation === 'auto') return false;
  if (!candidateMatchesLink(upstream, model, link, prefixHashKey)) return false;
  if (payload.input.some(isOpenAIResponsesCompactShimItem)) return false;
  if (hostedToolShimWillActivate(payload, model)) return false;
  return true;
};

// Promotes candidates matching the active responses upstream link ahead of
// randomized load-balancing while leaving relative order among ties intact.
export const prioritizeOpenAIResponsesLinkedCandidates = (
  candidates: readonly GatewayModelCandidate[],
  link: StoredResponsesUpstreamLink,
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

// Loads the deferred historical snapshot on demand (memoized per request on
// `services.responsesSession`), unwraps historical affinity annotations, checks
// candidate affinity compatibility, and prepends unwrapped historical items to
// the suffix so downstream `project-affinity-ingress` projects both in one pass.
export const expandDeferredOpenAIResponsesHistory = async (options: {
  readonly deferredHistory: DeferredOpenAIResponsesHistory;
  readonly suffixPayload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly candidate: GatewayModelCandidate;
  readonly services: GatewayServices;
}): Promise<
  | { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload<TextValue> }
  | { readonly ok: false; readonly error: Err<OperationError<ProtocolError<'openaiResponses'>>> }
> => {
  const { deferredHistory, suffixPayload, candidate, services } = options;
  const items = await services.responsesSession.expandDeferredSnapshot(deferredHistory.previousResponseId);
  if (items === null) {
    await services.gatewayRepo.responsesUpstreamLinks.delete(
      services.auth.apiKey.id,
      deferredHistory.previousResponseId,
    );
    services.dump?.error('gateway');
    return {
      ok: false,
      error: sessionErrorToOperationError({
        kind: 'previous_response_not_found',
        previousResponseId: deferredHistory.previousResponseId,
      }),
    };
  }

  const unwrapped = await unwrapOpenAIResponsesAffinity(
    { input: items.map(row => row.payload.item as CanonicalOpenAIResponsesInputItem<TextValue>) },
    affinityCodecFor(services),
  );
  const selected = selectAffinityCandidates([candidate], unwrapped.analysis);
  if ('kind' in selected) {
    services.dump?.error('gateway');
    return {
      ok: false,
      error: openaiResponsesRoutingUnavailableError(selected.message),
    };
  }

  return {
    ok: true,
    payload: {
      ...suffixPayload,
      input: [...unwrapped.payload.input, ...suffixPayload.input],
    },
  };
};
