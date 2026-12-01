import type { UpstreamServices, UpstreamSnapshot } from './pipeline-facts.ts';
import { sendHttpRequest, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { defineFacts, optional, required } from '@floway-dev/pipeline';

export interface UpstreamHttpRequestFacts {
  'http.headers': HttpHeaders;
  'http.url': string;
  'http.method': string;
  'http.body': Uint8Array | null;
  upstream: UpstreamSnapshot;
}

export interface UpstreamHttpResponseFacts {
  http: HttpResponseFact | null;
  'http.error': HttpStreamError;
}

const { defineStage } = defineFacts<UpstreamHttpRequestFacts, UpstreamHttpResponseFacts, UpstreamServices>();

export const httpTerminal = defineStage({
  name: 'http',
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      upstream: required<UpstreamSnapshot>(),
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      'http.error': optional<HttpStreamError>(),
    },
  },
  async execute(facts, scope) {
    if (scope.signal.aborted) {
      return { http: null, 'http.error': { kind: 'abort', cause: scope.signal.reason } };
    }
    const fetcher = await scope.services.fetcher(facts.upstream);
    const sent = await sendHttpRequest(fetcher, {
      url: facts['http.url'],
      method: facts['http.method'],
      headers: facts['http.headers'],
      body: facts['http.body'],
    }, scope.signal);
    if (!sent.ok) return { http: null, 'http.error': sent.error };

    const { body: source, ...response } = sent.value;
    return { http: { ...response, body: source === null ? null : scope.createStream(() => source) } };
  },
});
