import { encodeUtf8, parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  chatOperationFacts,
  type OpenAIResponsesHttpDelivery,
  type OpenAIResponsesWsSession,
} from '../../common/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  canonicalizeOpenAIResponsesPayload,
  type CanonicalOpenAIResponsesPayload,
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

export const parseOpenAIResponsesHttpStage = chatOperationFacts<
  'openaiResponses',
  OpenAIResponsesHttpDelivery
>().defineStage({
  name: 'openai-responses:parse-http',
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
        payload: required<CanonicalOpenAIResponsesPayload>(),
        delivery: required<OpenAIResponsesHttpDelivery>(),
        // Declare optional WebSocket slots so shared downstream stages can
        // branch on WebSocket presence while HTTP entry keeps its exact keys.
        'ws.session': optional<OpenAIResponsesWsSession>(),
        'ws.responseId': optional<string>(),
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

    const wantsStream = canonical.stream === true;
    scope.services.dump?.setWantsStream(wantsStream);
    scope.services.dump?.requestedModel(canonical.model);

    const { 'http.url': _url, 'http.method': _method, 'http.body': _body, ...forward } = facts;
    return await scope.next({
      ...forward,
      requestedModel: canonical.model,
      payload: {
        ...canonical,
        stream: true,
      },
      delivery: {
        stream: wantsStream,
        createdAt: Math.floor(facts['serve.startedAt'] / 1000),
      },
    });
  },
});
