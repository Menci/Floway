import {
  responsesPrefixHashKeyFor,
  type GatewayServices,
} from '../../../common/index.ts';
import type { UpstreamTranslationMeta } from '../../common/index.ts';
import {
  canUseOpenAIResponsesMode1,
  expandDeferredOpenAIResponsesHistory,
  type DeferredOpenAIResponsesHistory,
} from '../lib/mode1.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type { TextValue } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import {
  classifyOpenAIResponsesPreviousResponseMismatch,
  type OpenAIResponsesAction,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const deferredDispatchResponseSlots = () => ({
  response: required<ProtocolOperationResult<'openaiResponses'>>(),
  upstreamTranslation: optional<UpstreamTranslationMeta>(),
});

// Per-candidate Mode 1 dispatch and on-demand history expansion boundary.
// When the candidate matches a live Mode 1 link and no full-history stage
// applies, dispatches only the client suffix with `mode1UpstreamResponseId`.
// On candidate mismatch, full-history requirement, or upstream pre-stream
// `previous_response_id` rejection, expands the deferred snapshot on demand via
// the `mode1` deferred-history registry (`OpenAIResponsesStatefulStore`) and
// re-enters the full target pipeline (Mode 2 -> Mode 3).
export const resolveOpenAIResponsesDeferredHistoryStage = defineStep({
  name: 'gateway:openai-responses:resolve-deferred-history',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
      deferredHistory: optional<DeferredOpenAIResponsesHistory>(),
    },
    consumes: ['deferredHistory'],
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      mode1UpstreamResponseId: optional<string>(),
    },
  },
  response: {
    needs: deferredDispatchResponseSlots(),
    provides: deferredDispatchResponseSlots(),
  },
  shortCircuit: deferredDispatchResponseSlots(),
  execute: async (req, scope) => {
    const { deferredHistory, ...rest } = req;
    if (deferredHistory === undefined) {
      return await scope.next(rest);
    }

    const mode1Eligible = canUseOpenAIResponsesMode1({
      upstream: req.upstream,
      model: req.model,
      payload: req.payload,
      action: req.action,
      link: deferredHistory.link,
      prefixHashKey: responsesPrefixHashKeyFor(scope.services.auth),
    });

    if (mode1Eligible) {
      const mode1Call = scope.next({
        ...rest,
        mode1UpstreamResponseId: deferredHistory.link.upstreamResponseId,
      });
      const mode1Res = await mode1Call;
      if (mode1Res.response.ok) {
        scope.services.responsesSession.setMode1ChainedParent(deferredHistory.previousResponseId);
        return mode1Res;
      }
      const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(mode1Res.response.error);
      if (mismatch === 'none') {
        return mode1Res;
      }

      scope.cancel(mode1Call);
      const deletedUpstreamResponseIds = await scope.services.gatewayRepo.responsesUpstreamLinks.deleteAncestors(
        scope.services.auth.apiKey.id,
        deferredHistory.previousResponseId,
      );
      const upstreamResponseIds = deletedUpstreamResponseIds.length > 0
        ? deletedUpstreamResponseIds
        : [deferredHistory.link.upstreamResponseId];
      await scope.services.responsesSession.deleteAncestorsByResponseIds(
        req.upstream.id,
        upstreamResponseIds,
      );
      if (mismatch === 'unsupported') {
        scope.services.responsesSession.suppressWriteForUpstream(req.upstream.id);
      }
      scope.services.dump?.beginFailoverAttempt();
      scope.services.responsesSession.beginAttempt();
    }

    const expanded = await expandDeferredOpenAIResponsesHistory({
      deferredHistory,
      suffixPayload: req.payload,
      candidate: req.candidate,
      upstream: req.upstream,
      model: req.model,
      services: scope.services,
    });
    if (!expanded.ok) {
      return { response: expanded.error };
    }

    return await scope.next({
      ...rest,
      payload: expanded.payload,
    });
  },
});
