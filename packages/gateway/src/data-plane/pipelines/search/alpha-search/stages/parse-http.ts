import { jsonErrorHttpResponse, type GatewayServices } from '../../../common/index.ts';
import { alphaSearchRequestSchema } from '../lib/schema.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { HttpRequestBody, SseWritableFrame } from '@floway-dev/protocols/common';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type { HttpResponseBody, HttpResponseHead } from '@floway-dev/upstream';

export const parseAlphaSearchHttpStage = defineStep({
  name: 'gateway:alpha-search:parse-http',
  services: service<GatewayServices>(),
  request: {
    needs: {
      'inbound.http.url': required<string>(),
      'inbound.http.method': required<string>(),
      'inbound.http.body': required<HttpRequestBody>(),
    },
    consumes: ['inbound.http.url', 'inbound.http.method', 'inbound.http.body'],
    provides: {
      payload: required<OpenAIAlphaSearchPayload>(),
    },
  },
  shortCircuit: {
    'inbound.http.head': required<HttpResponseHead>(),
    'inbound.http.body': required<HttpResponseBody<SseWritableFrame>>(),
  },
  execute: async (req, scope) => {
    const { 'inbound.http.url': _url, 'inbound.http.method': _method, 'inbound.http.body': rawBody, ...rest } = req;
    const invalid = (message: string) => {
      scope.services.dump?.error('gateway');
      return jsonErrorHttpResponse(400, { error: message });
    };

    if (rawBody.kind !== 'json') {
      return invalid('Malformed JSON in request body');
    }

    const validated = alphaSearchRequestSchema.safeParse(rawBody.value);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      return invalid(issue?.message ?? 'Invalid input');
    }

    return await scope.next({
      ...rest,
      payload: validated.data,
    });
  },
});
