import { gatewayFactsFor } from '../../../common/facts.ts';
import { jsonHttpResponse, localHttpHead, openaiErrorPayload } from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import { parseRerankRequest, type CanonicalRerankRequest } from '@floway-dev/protocols/rerank';

const { defineStage } = gatewayFactsFor<'rerank'>();

export const createParseRerankStage = (dialect: RerankSourceProtocol) =>
  defineStage({
    name: `rerank.${dialect}.parse`,
    through: {
      request: {
        needs: {
          'http.url': required<string>(),
          'http.method': required<string>(),
          'http.body': required<Uint8Array | null>(),
          'serve.startedAt': required<number>(),
        },
        provides: {
          requestedModel: required<string>(),
          payload: required<CanonicalRerankRequest>(),
        },
        consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
      },
    },
    async execute(facts, scope) {
      const {
        'http.url': _url,
        'http.method': _method,
        'http.body': body,
        'serve.startedAt': _startedAt,
        ...rest
      } = facts;
      const invalid = (message: string) => {
        scope.services.dump?.error('gateway');
        return { http: jsonHttpResponse(localHttpHead(400), openaiErrorPayload(message)) };
      };
      const parsedBody = parseJsonRequestBody(body);
      if (!parsedBody.ok) return invalid('Rerank request body must be valid JSON');

      let parsed: ReturnType<typeof parseRerankRequest>;
      try {
        parsed = parseRerankRequest(dialect, parsedBody.value);
      } catch (error) {
        if (!(error instanceof Error)) throw error;
        return invalid(error.message);
      }

      scope.services.dump?.requestedModel(parsed.model);
      return await scope.next({
        ...rest,
        requestedModel: parsed.model,
        payload: parsed.request,
      });
    },
  });
