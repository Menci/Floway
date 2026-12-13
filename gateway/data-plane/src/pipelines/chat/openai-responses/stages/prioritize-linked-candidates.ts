import {
  responsesPrefixHashKeyFor,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  prioritizeOpenAIResponsesLinkedCandidates,
  type DeferredOpenAIResponsesHistory,
} from '../lib/session/link.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';

export const createPrioritizeOpenAIResponsesLinkedCandidatesStage = (namePrefix?: string) =>
  defineStep({
    name: namePrefix !== undefined
      ? `${namePrefix}:prioritize-linked-candidates`
      : 'gateway:openai-responses:prioritize-linked-candidates',
    services: service<GatewayServices>(),
    request: {
      needs: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        'openaiResponses.stateful.deferredHistory': optional<DeferredOpenAIResponsesHistory>(),
      },
      provides: {
        candidates: required<readonly GatewayModelCandidate[]>(),
      },
    },
    execute: async (req, scope) => {
      const deferredHistory = req['openaiResponses.stateful.deferredHistory'];
      if (deferredHistory === undefined) {
        return await scope.next(req);
      }
      const candidates = prioritizeOpenAIResponsesLinkedCandidates(
        req.candidates,
        deferredHistory.link,
        responsesPrefixHashKeyFor(scope.services.auth),
      );
      if (candidates === req.candidates) {
        return await scope.next(req);
      }
      return await scope.next({
        ...req,
        candidates,
      });
    },
  });
