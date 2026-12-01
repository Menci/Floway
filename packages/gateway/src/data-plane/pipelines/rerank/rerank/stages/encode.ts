import { gatewayFactsFor, type SelectedCandidate } from '../../../common/facts.ts';
import {
  allowsBody,
  encodedHttpResponse,
  errorHttpResponse,
  jsonHttpResponse,
  localHttpHead,
} from '../../../common/lib/errors.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import { renderRerankResponse, type CanonicalRerankRequest } from '@floway-dev/protocols/rerank';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const { defineStage } = gatewayFactsFor<'rerank'>();

export const createEncodeRerankStage = (dialect: RerankSourceProtocol) =>
  defineStage({
    name: `rerank.${dialect}.encode`,
    through: {
      request: {
        needs: {
          payload: required<CanonicalRerankRequest>(),
        },
        provides: {},
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'rerank'>>(),
          candidate: optional<SelectedCandidate>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
        },
        consumes: ['outcome'],
      },
    },
    async execute(facts, scope) {
      const { http, outcome, ...rest } = await scope.next(facts);
      if (outcome.kind === 'error') {
        if (scope.signal.aborted) {
          scope.services.dump?.failed(scope.signal.reason);
        } else {
          scope.services.dump?.error(
            outcome.source === 'upstream' ? 'upstream' : 'gateway',
            rest.candidate?.upstream.id,
          );
        }
        return { ...rest, http: errorHttpResponse(http, outcome, scope.signal.aborted) };
      }

      const head = http ?? localHttpHead(200);
      if (outcome.result instanceof Uint8Array) {
        const contentType = getHeader(head.headers, 'content-type') === undefined ? 'application/json' : undefined;
        return { ...rest, http: encodedHttpResponse(head, allowsBody(head.status) ? outcome.result : null, contentType) };
      }

      const target = rest.candidate?.model.rerankTarget;
      if (target === undefined) {
        throw new Error('A cross-dialect rerank result requires its selected candidate target protocol');
      }
      const rendered = renderRerankResponse(dialect, target.protocol, outcome.result, facts.payload);
      return { ...rest, http: jsonHttpResponse(head, rendered) };
    },
  });
