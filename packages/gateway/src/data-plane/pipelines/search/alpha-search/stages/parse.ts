import { gatewayOperationFacts } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import { invalidRequestResponse } from '../../../common/lib/error-envelope.ts';
import { alphaSearchRequestSchema } from '../lib/request-schema.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';

export const alphaSearchParseStage = gatewayOperationFacts<'alphaSearch'>().defineStage({
  name: 'parse:alpha-search',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      provides: {
        payload: required<JsonObject>(),
      },
      consumes: ['http.url', 'http.method', 'http.body', 'serve.startedAt'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
      },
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
      return { http: invalidRequestResponse('Alpha Search request body must be valid JSON.', 'invalid_request_error') };
    }

    const validated = alphaSearchRequestSchema.safeParse(json.value);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      scope.services.dump?.error('gateway');
      return { http: invalidRequestResponse(issue?.message ?? 'Invalid input', 'invalid_request_error') };
    }

    const {
      'http.url': _url,
      'http.method': _method,
      'http.body': _body,
      'serve.startedAt': _startedAt,
      ...rest
    } = facts;
    return await scope.next({
      ...rest,
      payload: validated.data as JsonObject,
    });
  },
});
