import {
  projectOpenAIResponsesAffinityIngress,
  unwrapOpenAIResponsesAffinity,
} from './affinity.ts';
import { containsCompactionTrigger } from './compact.ts';
import {
  openaiResponsesRoutingUnavailableError,
  sessionErrorToOperationError,
} from './errors.ts';
import type { OpenAIResponsesStatefulStore } from './session-store.ts';
import { openaiResponsesTargetPicker } from './shape.ts';
import {
  responsesPrefixHashKeyFor,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  affinityCodecFor,
  targetCompatibilityIdentity,
  type AffinityUnwrapResult,
} from '../../common/index.ts';
import { selectAffinityCandidates } from '../../common/lib/affinity.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import type { StoredResponsesUpstreamLink } from '@floway-dev/gateway-repo';
import { defineSpace, type Err } from '@floway-dev/pipeline';
import type { PolyHashKey } from '@floway-dev/poly-hash';
import {
  collectOpenAIResponsesToolEntries,
  WEB_SEARCH_HOSTED_TYPE_NAMES,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesErrorBodyEx,
} from '@floway-dev/protocols/openai-responses';
import {
  computeUpstreamResponsesSessionKey,
  upstreamRegistry,
  type OpenAIResponsesAction,
  type OperationError,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface DeferredOpenAIResponsesHistory {
  readonly previousResponseId: string;
  readonly link: StoredResponsesUpstreamLink;
}

// Pure-data pipeline space carrying the active Mode 1 link reference across
// routing/failover stages without placing closures or stores in pipeline space.
export const openaiResponsesSessionSpace = defineSpace<
  { deferredHistory: DeferredOpenAIResponsesHistory },
  Record<never, never>
>();

type CachedHistoricalExpansion =
  | {
    readonly ok: true;
    readonly unwrapped: AffinityUnwrapResult<{ readonly input: CanonicalOpenAIResponsesInputItem[] }>;
  }
  | { readonly ok: false; readonly previousResponseId: string };

interface DeferredHistoryController {
  readonly previousResponseId: string;
  readonly store: OpenAIResponsesStatefulStore;
  expansionPromise: Promise<CachedHistoricalExpansion> | null;
}

const deferredHistoryRegistry = new WeakMap<GatewayServices, DeferredHistoryController>();

export const registerDeferredOpenAIResponsesHistory = (
  services: GatewayServices,
  previousResponseId: string,
  store: OpenAIResponsesStatefulStore,
): void => {
  deferredHistoryRegistry.set(services, {
    previousResponseId,
    store,
    expansionPromise: null,
  });
};

export const clearDeferredOpenAIResponsesHistory = (services: GatewayServices): void => {
  deferredHistoryRegistry.delete(services);
};

const WEB_SEARCH_HOSTED_TYPES: ReadonlySet<string> = new Set<string>(WEB_SEARCH_HOSTED_TYPE_NAMES);

const hostedToolShimWillActivate = (
  payload: CanonicalOpenAIResponsesPayload,
  model: UpstreamModel,
): boolean => {
  const webSearchShimmed = model.options.openaiResponsesWebSearch === 'shim';
  const imageGenShimmed = model.options.openaiResponsesImageGeneration === 'shim';
  if (!webSearchShimmed && !imageGenShimmed) return false;

  const declarations = collectOpenAIResponsesToolEntries(payload);
  if (webSearchShimmed) {
    if (declarations.some(entry => WEB_SEARCH_HOSTED_TYPES.has(entry.tool.type))) return true;
    if (payload.input.some(item => item.type === 'web_search_call')) return true;
  }
  if (imageGenShimmed) {
    if (declarations.some(entry => entry.tool.type === 'image_generation')) return true;
    if (payload.input.some(item => item.type === 'image_generation_call')) return true;
  }
  return false;
};

export const candidateMatchesMode1Link = (
  candidate: Pick<GatewayModelCandidate, 'upstream' | 'model'>,
  link: StoredResponsesUpstreamLink,
  prefixHashKey: PolyHashKey,
): boolean => {
  if (candidate.upstream.id !== link.upstreamId) return false;
  if (candidate.model.upstreamModelId !== link.upstreamModelId) return false;
  if (openaiResponsesTargetPicker.pick(candidate.model.endpoints) !== 'openaiResponses') return false;

  const policy = upstreamRegistry.get(candidate.upstream.kind).openaiResponsesSessionPolicy;
  if (policy === undefined) return false;
  if (policy.resolveRetentionSeconds(candidate.upstream, candidate.model) <= 0) return false;

  const sessionKey = computeUpstreamResponsesSessionKey(
    prefixHashKey,
    policy.resolveScopeKey(candidate.upstream),
  );
  return sessionKey === link.upstreamSessionKey;
};

export const canUseOpenAIResponsesMode1 = (args: {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly action: OpenAIResponsesAction;
  readonly link: StoredResponsesUpstreamLink;
  readonly prefixHashKey: PolyHashKey;
}): boolean => {
  const { upstream, model, payload, action, link, prefixHashKey } = args;
  if (action !== 'generate') return false;
  if (payload.conversation != null || payload.prompt != null) return false;
  if (containsCompactionTrigger(payload.input)) return false;
  if (hostedToolShimWillActivate(payload, model)) return false;
  return candidateMatchesMode1Link({ upstream, model }, link, prefixHashKey);
};

export const prioritizeOpenAIResponsesMode1Candidates = (
  candidates: readonly GatewayModelCandidate[],
  link: StoredResponsesUpstreamLink,
  prefixHashKey: PolyHashKey,
): readonly GatewayModelCandidate[] => {
  if (candidates.length <= 1) return candidates;

  const exactMatches: GatewayModelCandidate[] = [];
  const upstreamMatches: GatewayModelCandidate[] = [];
  const rest: GatewayModelCandidate[] = [];
  for (const candidate of candidates) {
    if (candidateMatchesMode1Link(candidate, link, prefixHashKey)) {
      exactMatches.push(candidate);
    } else if (candidate.upstream.id === link.upstreamId) {
      upstreamMatches.push(candidate);
    } else {
      rest.push(candidate);
    }
  }
  if (exactMatches.length === 0 && upstreamMatches.length === 0) return candidates;
  return [...exactMatches, ...upstreamMatches, ...rest];
};

const loadCachedHistoricalExpansion = async (
  controller: DeferredHistoryController,
  services: GatewayServices,
): Promise<CachedHistoricalExpansion> => {
  controller.expansionPromise ??= (async (): Promise<CachedHistoricalExpansion> => {
    const items = await controller.store.expandDeferredSnapshot();
    if (items === null) {
      await services.gatewayRepo.responsesUpstreamLinks.delete(
        services.auth.apiKey.id,
        controller.previousResponseId,
      );
      return { ok: false, previousResponseId: controller.previousResponseId };
    }
    const rawInput = items.map(row => row.payload.item as CanonicalOpenAIResponsesInputItem);
    const unwrapped = await unwrapOpenAIResponsesAffinity(
      { input: rawInput },
      affinityCodecFor(services),
    );
    return { ok: true, unwrapped };
  })();
  return await controller.expansionPromise;
};

export const expandDeferredOpenAIResponsesHistory = async (args: {
  readonly deferredHistory: DeferredOpenAIResponsesHistory;
  readonly suffixPayload: CanonicalOpenAIResponsesPayload;
  readonly candidate: GatewayModelCandidate;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly services: GatewayServices;
}): Promise<
  | { readonly ok: true; readonly payload: CanonicalOpenAIResponsesPayload }
  | { readonly ok: false; readonly error: Err<OperationError<OpenAIResponsesErrorBodyEx>> }
> => {
  const { deferredHistory, suffixPayload, candidate, upstream, model, services } = args;
  const controller = deferredHistoryRegistry.get(services);
  if (controller === undefined || controller.previousResponseId !== deferredHistory.previousResponseId) {
    throw new Error(
      `Invariant broken: deferred OpenAI Responses history controller missing for "${deferredHistory.previousResponseId}"`,
    );
  }

  const expanded = await loadCachedHistoricalExpansion(controller, services);
  if (!expanded.ok) {
    return {
      ok: false,
      error: sessionErrorToOperationError({
        kind: 'previous_response_not_found',
        previousResponseId: expanded.previousResponseId,
      }),
    };
  }

  const selected = selectAffinityCandidates([candidate], expanded.unwrapped.analysis);
  if ('kind' in selected) {
    return {
      ok: false,
      error: openaiResponsesRoutingUnavailableError(selected.message),
    };
  }

  const projectedHistory = projectOpenAIResponsesAffinityIngress(
    expanded.unwrapped.payload,
    targetCompatibilityIdentity(upstream, model),
  );
  return {
    ok: true,
    payload: {
      ...suffixPayload,
      input: [...projectedHistory.input, ...suffixPayload.input],
    },
  };
};

export const mode1PrefixHashKeyFor = (services: GatewayServices): PolyHashKey =>
  responsesPrefixHashKeyFor(services.auth);
