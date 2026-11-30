import { readCopilotAuth } from '../../../config.ts';
import { hasCopilotQuotaHeaders, type CopilotRuntime } from '../../../runtime.ts';
import { copilotCommonFacts } from '../facts.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { joinBaseAndPath, type UpstreamSnapshot } from '@floway-dev/upstream';

export const createAuthorize = (runtime: CopilotRuntime) => copilotCommonFacts.defineStage({
  name: 'copilot.authorize',
  through: {
    request: {
      needs: {
        'http.url': required<string>(),
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.headers': required<HttpHeaders>(),
      },
      consumes: [],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        'copilot.dispatched': required<true>(),
      },
      consumes: [],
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
    const { upstream } = facts;
    const fetcher = await scope.services.fetcher(upstream);
    const credentials = await runtime.credentials(
      readCopilotAuth(upstream),
      fetcher,
      scope.signal,
      (message, cause) => {
        scope.log.withField('upstreamId', upstream.id).withError(cause).warn(message);
      },
    );
    const { quotaTarget } = credentials;
    const observeQuota = (headers: HttpHeaders): void => {
      if (quotaTarget === null || !hasCopilotQuotaHeaders(headers)) return;
      scope.detach(async ({ log }) => {
        try {
          await runtime.observeQuota(quotaTarget, headers);
        } catch (error) {
          log.withField('upstreamId', quotaTarget.id).withError(error).warn('Failed to persist Copilot quota');
          throw error;
        }
      });
    };
    if (!credentials.ok) {
      const { error } = credentials;
      if (error.kind === 'io') return { http: null, 'http.error': error.error };
      const { body, ...response } = error.response;
      observeQuota(response.headers);
      return { http: { ...response, body: body === null ? null : scope.createStream(() => body) } };
    }

    const { baseUrl, token } = credentials.value;
    const headers = setHeader(facts['http.headers'], 'authorization', token.map(value => `Bearer ${value}`));
    const url = joinBaseAndPath(baseUrl, facts['http.url']);
    const answer = await scope.next({ ...facts, 'http.url': url, 'http.headers': headers });
    if (answer.http !== null) observeQuota(answer.http.headers);
    return { ...answer, 'copilot.dispatched': true };
  },
});
