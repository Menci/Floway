import {
  responsesPrefixHashKeyFor,
  type DeferredOpenAIResponsesHistory,
  type GatewayServices,
} from '../../../common/index.ts';
import type { UpstreamTranslationMeta } from '../../common/index.ts';
import {
  canUseOpenAIResponsesUpstreamLink,
  expandDeferredOpenAIResponsesHistory,
} from '../lib/session/link.ts';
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
  type OpenAIResponsesUpstreamLinkTarget,
  type OpenAIResponsesUpstreamSessionMode,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const deferredDispatchResponseSlots = () => ({
  response: required<ProtocolOperationResult<'openaiResponses'>>(),
  upstreamTranslation: optional<UpstreamTranslationMeta>(),
  'openaiResponses.stateful.linkTarget': optional<OpenAIResponsesUpstreamLinkTarget>(),
});

// Per-candidate direct upstream-link dispatch and on-demand history expansion
// boundary. When the candidate matches a live responses upstream link and no
// full-history stage applies, dispatches only the client suffix with
// `upstreamMode = { kind: 'direct', previousResponseId }`. On candidate
// mismatch, full-history requirement, or upstream pre-stream
// `previous_response_id` rejection, expands the deferred snapshot on demand via
// `services.responsesSession` and re-enters the full target pipeline
// (prefix-matched session -> stateless replay).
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
    needs: deferredDispatchResponseSlots(),
    provides: deferredDispatchResponseSlots(),
  },
  shortCircuit: deferredDispatchResponseSlots(),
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
      await scope.services.gatewayRepo.responsesUpstreamLinks.delete(
        scope.services.auth.apiKey.id,
        deferredHistory.previousResponseId,
      );
      await scope.services.responsesSession.deleteByResponseId(
        req.upstream.id,
        deferredHistory.link.upstreamResponseId,
      );
      if (mismatch === 'unsupported') {
        fallbackMode = { kind: 'no-write' };
      }
      scope.services.dump?.beginFailoverAttempt();
    }

    const expanded = await expandDeferredOpenAIResponsesHistory({
      deferredHistory,
      suffixPayload: req.payload,
      candidate: req.candidate,
      services: scope.services,
    });
    if (!expanded.ok) {
      return { response: expanded.error };
    }

    return await scope.next({
      ...rest,
      payload: expanded.payload,
      ...(fallbackMode !== undefined
        ? { 'openaiResponses.stateful.upstreamMode': fallbackMode }
        : {}),
    });
  },
});
