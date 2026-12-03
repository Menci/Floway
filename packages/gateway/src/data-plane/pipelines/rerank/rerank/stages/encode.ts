import type { SelectedCandidate } from '../../../common/facts.ts';
import {
  bytesHttpResponse,
  jsonHttpResponse,
  protocolErrorHttpResponse,
} from '../../../common/lib/encode-response.ts';
import { rerankFacts } from '../lib/facts.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  renderRerankResponse,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const createRerankEncodeStage = (dialect: RerankSourceProtocol) =>
  rerankFacts.defineStage({
    name: `encode:rerank:${dialect}`,
    through: {
      request: {
        needs: {
          payload: required<CanonicalRerankRequest>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'rerank'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          decodedRerank: optional<CanonicalRerankResponse>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
        },
        consumes: ['outcome', 'decodedRerank'],
      },
    },
    execute: async (facts, scope) => {
      const back = await scope.next(facts);
      const { outcome, decodedRerank, ...rest } = back;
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
        throw new Error('Rerank upstream returned an unexpected streaming outcome');
      }

      const targetProtocol = back.selectedCandidate?.model.rerankTarget?.protocol;
      if (targetProtocol === undefined || targetProtocol === dialect) {
        const contentType = (back.http !== null ? getHeader(back.http.headers, 'content-type') : undefined)
          ?? 'application/json';
        return {
          ...rest,
          http: bytesHttpResponse(outcome.value, back.http, { contentType, startedAt }),
        };
      }

      if (decodedRerank === undefined) {
        throw new Error(`Missing decoded cross-dialect rerank response for target protocol ${targetProtocol}`);
      }

      const rendered = renderRerankResponse(dialect, targetProtocol, decodedRerank, facts.payload);
      return {
        ...rest,
        http: jsonHttpResponse(rendered, back.http, { startedAt }),
      };
    },
  });
