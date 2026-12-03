import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  bytesHttpResponse,
  jsonHttpResponse,
  protocolErrorHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { decisionFacts } from '../lib/facts.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { DecisionProtocol } from '@floway-dev/protocols/common';
import {
  renderDecisionResponse,
  type CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const createDecisionEncodeStage = (dialect: DecisionProtocol) =>
  decisionFacts.defineStage({
    name: `encode:decision:${dialect}`,
    through: {
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'decision'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          decodedDecision: optional<CanonicalDecisionResponse>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
        },
        consumes: ['outcome', 'decodedDecision'],
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      const { outcome, decodedDecision, ...rest } = back;
      const startedAt = back.http?.startedAt ?? performance.now();

      if (outcome.kind === 'error') {
        return {
          ...rest,
          http: protocolErrorHttpResponse(outcome.error, back.http, 'openai', {
            signal: scope.signal,
            ...(scope.services.dump !== undefined ? { dump: scope.services.dump } : {}),
            ...(back.selectedCandidate !== undefined ? { upstreamId: back.selectedCandidate.upstream.id } : {}),
            startedAt,
          }),
        };
      }

      if (outcome.kind !== 'result') {
        throw new Error('Decision upstream returned an unexpected streaming outcome');
      }

      const targetProtocol = back.selectedCandidate?.model.decisionTarget?.protocol;
      if (targetProtocol === undefined || targetProtocol === dialect) {
        const contentType = (back.http !== null ? getHeader(back.http.headers, 'content-type') : undefined)
          ?? 'application/json';
        return {
          ...rest,
          http: bytesHttpResponse(outcome.value, back.http, { contentType, startedAt }),
        };
      }

      if (decodedDecision === undefined) {
        throw new Error(`Missing decoded cross-dialect decision response for target protocol ${targetProtocol}`);
      }

      const rendered = renderDecisionResponse(dialect, decodedDecision);
      return {
        ...rest,
        http: jsonHttpResponse(rendered, back.http, { startedAt }),
      };
    },
  });
