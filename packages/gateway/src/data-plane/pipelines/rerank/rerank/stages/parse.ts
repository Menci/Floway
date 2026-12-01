import { gatewayOperationFacts } from '../../../common/facts.ts';
import { encodeUtf8, parseJsonBytes } from '../../../common/lib/body-reader.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { RerankSourceProtocol } from '@floway-dev/protocols/common';
import {
  parseRerankRequest,
  type CanonicalRerankRequest,
  type ParsedRerankRequest,
} from '@floway-dev/protocols/rerank';

const invalidRequestResponse = (message: string): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({ error: { message, type: 'api_error' } })),
  startedAt: performance.now(),
});

export const createRerankParseStage = (dialect: RerankSourceProtocol) =>
  gatewayOperationFacts<'rerank'>().defineStage({
    name: `rerank:${dialect}:parse`,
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
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
      },
    },
    execute: async (facts, scope) => {
      const json = parseJsonBytes(facts['http.body'] ?? new Uint8Array(0));
      if (!json.ok) {
        scope.services.dump?.error('gateway');
        return { http: invalidRequestResponse('Rerank request body must be valid JSON') };
      }

      let parsed: ParsedRerankRequest;
      try {
        parsed = parseRerankRequest(dialect, json.value);
      } catch (error) {
        scope.services.dump?.error('gateway');
        return { http: invalidRequestResponse(error instanceof Error ? error.message : String(error)) };
      }

      scope.services.dump?.requestedModel(parsed.model);
      const {
        'http.url': _url,
        'http.method': _method,
        'http.body': _body,
        'serve.startedAt': _startedAt,
        ...rest
      } = facts;
      return await scope.next({
        ...rest,
        requestedModel: parsed.model,
        payload: parsed.request,
      });
    },
  });
