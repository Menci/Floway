import {
  responsesPrefixHashKeyFor,
  type DeferredOpenAIResponsesHistory,
  type GatewayServices,
} from '../../../common/index.ts';
import { affinityCodecFor } from '../../common/index.ts';
import { selectAffinityCandidates } from '../../common/lib/affinity.ts';
import { unwrapOpenAIResponsesAffinity } from '../lib/affinity.ts';
import {
  openaiResponsesRoutingUnavailableError,
  openaiResponsesSessionErrorToOperationError,
} from '../lib/errors.ts';
import { canUseOpenAIResponsesUpstreamLink } from '../lib/session/link.ts';
import { expandDeferredOpenAIResponsesSnapshot } from '../lib/session/turn.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  ok,
  optional,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import {
  classifyOpenAIResponsesPreviousResponseMismatch,
  type OpenAIResponsesUpstreamSessionMode,
  type OperationError,
  type ProtocolError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// suffixPayload arrives unwrapped from unwrap-affinity; unwrap and validate
// deferred history here so downstream project-affinity-ingress projects the
// combined input in one pass.
const expandDeferredOpenAIResponsesHistory = async (options: {
  readonly deferredHistory: DeferredOpenAIResponsesHistory;
  readonly suffixPayload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly candidate: GatewayModelCandidate;
  readonly services: GatewayServices;
}): Promise<Result<CanonicalOpenAIResponsesPayload<TextValue>, OperationError<ProtocolError<'openaiResponses'>>>> => {
  const { deferredHistory, suffixPayload, candidate, services } = options;
  const items = await expandDeferredOpenAIResponsesSnapshot(deferredHistory);
  if (items === null) {
    await services.gatewayRepo.openaiResponsesUpstreamLinks.delete(
      services.auth.apiKey.id,
      deferredHistory.previousResponseId,
    );
    return openaiResponsesSessionErrorToOperationError({
      kind: 'previous_response_not_found',
      previousResponseId: deferredHistory.previousResponseId,
    });
  }

  const unwrapped = await unwrapOpenAIResponsesAffinity(
    { input: items.map(row => row.payload.item as CanonicalOpenAIResponsesInputItem<TextValue>) },
    affinityCodecFor(services),
  );
  const selected = selectAffinityCandidates([candidate], unwrapped.analysis);
  if ('kind' in selected) {
    return openaiResponsesRoutingUnavailableError(selected.message);
  }

  return ok({
    ...suffixPayload,
    input: [...unwrapped.payload.input, ...suffixPayload.input],
  });
};

export const resolveOpenAIResponsesDeferredHistoryStage = defineStep({
  name: 'gateway:openai-responses:resolve-deferred-history',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      'openaiResponses.stateful.deferredHistory': optional<DeferredOpenAIResponsesHistory>(),
    },
    consumes: ['openaiResponses.stateful.deferredHistory'],
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      'openaiResponses.stateful.upstreamMode': optional<OpenAIResponsesUpstreamSessionMode>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    const { 'openaiResponses.stateful.deferredHistory': deferredHistory, ...rest } = req;
    if (deferredHistory === undefined) {
      return await scope.next(rest);
    }

    let fallbackMode: OpenAIResponsesUpstreamSessionMode | undefined;
    const directLinkEligible = canUseOpenAIResponsesUpstreamLink({
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      link: deferredHistory.link,
      prefixHashKey: responsesPrefixHashKeyFor(scope.services.auth),
    });

    if (directLinkEligible) {
      const directCall = scope.next({
        ...rest,
        'openaiResponses.stateful.upstreamMode': {
          kind: 'direct',
          previousResponseId: deferredHistory.link.upstreamResponseId,
        },
      });
      const directRes = await directCall;
      if (directRes.response.ok) {
        return directRes;
      }
      const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(directRes.response.error);
      if (mismatch === 'none') {
        return directRes;
      }

      scope.cancel(directCall);
      await scope.services.gatewayRepo.openaiResponsesUpstreamLinks.delete(
        scope.services.auth.apiKey.id,
        deferredHistory.previousResponseId,
      );
      await scope.services.gatewayRepo.upstreamResponsesState.deleteByResponseId(
        req.upstream.id,
        scope.services.auth.apiKey.id,
        deferredHistory.link.upstreamResponseId,
      );
      if (mismatch === 'unsupported') {
        fallbackMode = { kind: 'no-write' };
      }
      scope.services.dump?.clearUpstreamAttemptError();
    }

    const expanded = await expandDeferredOpenAIResponsesHistory({
      deferredHistory,
      suffixPayload: req.payload,
      candidate: req.candidate,
      services: scope.services,
    });
    if (!expanded.ok) {
      return { response: expanded };
    }

    return await scope.next({
      ...rest,
      payload: expanded.value,
      ...(fallbackMode !== undefined
        ? { 'openaiResponses.stateful.upstreamMode': fallbackMode }
        : {}),
    });
  },
});
