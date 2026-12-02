import { encodeUtf8, parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  chatOperationFacts,
  type OpenAIResponsesCompactDelivery,
} from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesCompactPayload,
} from '@floway-dev/protocols/openai-responses';

const badRequestResponse = (
  message: string,
  extra?: { readonly param?: string; readonly code?: string | null },
): HttpResponseFact => ({
  status: 400,
  headers: [['content-type', 'application/json']],
  body: encodeUtf8(JSON.stringify({
    error: {
      type: 'invalid_request_error',
      message,
      ...(extra?.param !== undefined ? { param: extra.param } : {}),
      ...(extra?.code !== undefined ? { code: extra.code } : {}),
    },
  })),
  startedAt: performance.now(),
});

export const parseOpenAIResponsesCompactHttpStage = chatOperationFacts<
  'openaiResponsesCompact',
  OpenAIResponsesCompactDelivery
>().defineStage({
  name: 'openai-responses-compact:parse-http',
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
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
        delivery: required<OpenAIResponsesCompactDelivery>(),
      },
      consumes: ['http.url', 'http.method', 'http.body'],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
    },
  },
  execute: async (facts, scope) => {
    const rawBody = facts['http.body'];
    if (rawBody === null || rawBody.byteLength === 0) {
      scope.services.dump?.error('gateway');
      return { http: badRequestResponse('Request body must be valid JSON.') };
    }

    const parsed = parseJsonBytes(rawBody, { preserveRawNumbers: true });
    if (!parsed.ok) {
      scope.services.dump?.error('gateway');
      return { http: badRequestResponse(`Request body must be valid JSON: ${parsed.message}`) };
    }

    const canonical = canonicalizeOpenAIResponsesPayload(parsed.value);
    if (!('input' in canonical)) {
      scope.services.dump?.error('gateway');
      return {
        http: badRequestResponse(canonical.error.message, {
          ...(canonical.error.param !== undefined ? { param: canonical.error.param } : {}),
          code: canonical.error.code ?? null,
        }),
      };
    }

    scope.services.dump?.setWantsStream(false);
    scope.services.dump?.requestedModel(canonical.model);

    const { 'http.url': _url, 'http.method': _method, 'http.body': _body, ...forward } = facts;
    return await scope.next({
      ...forward,
      requestedModel: canonical.model,
      payload: canonical,
      delivery: {
        createdAt: Math.floor(facts['serve.startedAt'] / 1000),
      },
    });
  },
});
