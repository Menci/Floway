import {
  responsesPrefixHashKeyFor,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  prioritizeOpenAIResponsesMode1Candidates,
  type DeferredOpenAIResponsesHistory,
} from '../lib/mode1.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';

export const createPrioritizeOpenAIResponsesMode1CandidatesStage = (namePrefix?: string) =>
  defineStep({
    name: namePrefix !== undefined
      ? `${namePrefix}:prioritize-mode1-candidates`
      : 'gateway:openai-responses:prioritize-mode1-candidates',
    services: service<GatewayServices>(),
    request: {
      needs: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        deferredHistory: optional<DeferredOpenAIResponsesHistory>(),
      },
      provides: {
        candidates: required<readonly GatewayModelCandidate[]>(),
      },
    },
    execute: async (req, scope) => {
      if (req.deferredHistory === undefined || req.candidates.length <= 1) {
        return await scope.next(req);
      }
      const candidates = prioritizeOpenAIResponsesMode1Candidates(
        req.candidates,
        req.deferredHistory.link,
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
