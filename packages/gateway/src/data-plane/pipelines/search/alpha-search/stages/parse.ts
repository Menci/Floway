import { jsonHttpResponse, localHttpHead } from '../../../common/lib/errors.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { alphaSearchSpace } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { isJsonObject, type JsonObject } from '@floway-dev/protocols/common';

const { defineStage } = alphaSearchSpace;

export const parseAlphaSearch = defineStage({
  name: 'alphaSearch.parse',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.body': required<Uint8Array | null>(),
      },
      provides: {
        payload: required<JsonObject>(),
      },
      consumes: ['http.url', 'http.method', 'http.body'],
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
      ...rest
    } = facts;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return { http: jsonHttpResponse(localHttpHead(400), { error: message }) };
    };
    const parsed = parseJsonRequestBody(body);
    if (!parsed.ok) return invalid('Malformed JSON in request body');
    if (!isJsonObject(parsed.value)) return invalid('Alpha Search request body must be an object.');
    if (typeof parsed.value.model === 'string' && parsed.value.model.length > 0) {
      scope.services.dump?.requestedModel(parsed.value.model);
    }
    return await scope.next({
      ...rest,
      payload: parsed.value,
    });
  },
});
