import { hasChatGPTQuotaReading, parseChatGPTQuotaHeaders } from '../../../quota.ts';
import type { ChatGPTService } from '../../../service.ts';
import { chatgptCommonFacts, type ChatGPTAuthFact } from '../facts.ts';
import { HTTP_ERROR_BODY_BYTES, ioError, localFailure, parseUpstreamError } from '../lib/error.ts';
import { setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { optional, required, type ProducerScope } from '@floway-dev/pipeline';
import {
  readUpstreamBody,
  type ProtocolError,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const observeQuota = (
  service: ChatGPTService,
  http: HttpResponseFact,
  scope: ProducerScope<UpstreamServices>,
  upstream: UpstreamSnapshot,
  images: boolean,
): void => {
  const headers = new Headers();
  for (const [name, value] of http.headers) {
    if (typeof value !== 'string') throw new TypeError(`Expected a string ChatGPT response header value for ${name}`);
    headers.append(name, value);
  }
  const snapshot = parseChatGPTQuotaHeaders(headers, { now: new Date(), isRateLimited: http.status === 429 });
  if (images && !hasChatGPTQuotaReading(snapshot)) return;
  scope.detach(async ({ log }) => {
    try {
      await service.observeQuota(upstream, snapshot);
    } catch (error) {
      log.withError(error).withFields({ upstreamId: upstream.id }).warn('Failed to persist ChatGPT quota');
      throw error;
    }
  });
};

export const createAuthorizeAndRetryStage = (
  service: ChatGPTService,
  options: { readonly images?: boolean } = {},
) => {
  const images = options.images ?? false;
  return chatgptCommonFacts.defineStage({
    name: 'chatgpt.authorizeAndRetry',
    through: {
      request: {
        needs: {
          'http.headers': required<HttpHeaders>(),
          upstream: required<UpstreamSnapshot>(),
          'chatgpt.auth': required<ChatGPTAuthFact>(),
        },
        provides: { 'http.headers': required<HttpHeaders>() },
        consumes: ['chatgpt.auth'],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          'http.error': optional<HttpStreamError>(),
        },
        provides: {
          http: required<HttpResponseFact | null>(),
          'chatgpt.error': optional<ProtocolError>(),
        },
        consumes: [],
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
        'chatgpt.error': optional<ProtocolError>(),
      },
    },
    async execute(facts, scope) {
      const { 'chatgpt.auth': initialAuth, ...rest } = facts;
      const { upstream, 'http.headers': baseHeaders } = rest;
      let auth = initialAuth;
      let retried = false;

      while (true) {
        if (scope.signal.aborted) {
          return { http: null, 'http.error': { kind: 'abort', cause: scope.signal.reason } };
        }
        let headers = setHeader(baseHeaders, 'authorization', auth.bearer);
        if (auth.accountId !== null) headers = setHeader(headers, 'chatgpt-account-id', auth.accountId);

        const call = scope.next({ ...rest, 'http.headers': headers });
        const answer = await call;
        const { 'http.error': failure, http } = answer;
        if (failure !== undefined) return answer;
        if (http === null) throw new Error('Expected ChatGPT HTTP response headers or a dial error');

        if ((http.status >= 200 && http.status < 300) || http.status === 429) {
          observeQuota(service, http, scope, upstream, images);
        }
        if (http.status !== 401) return answer;

        const bytes = await readUpstreamBody(http.body, scope, HTTP_ERROR_BODY_BYTES);
        if (!bytes.ok) {
          if (bytes.error.kind === 'abort') {
            scope.abort(call).discard();
            return { http: null, 'http.error': bytes.error };
          }
          return { ...answer, http: { ...http, body: null }, 'chatgpt.error': ioError(bytes.error, http.status) };
        }

        const replay = () => ({ ...answer, http: { ...http, body: bytes.value } });
        const decision = service.classifyUnauthorized(
          upstream,
          auth.bearer,
          parseUpstreamError(new TextDecoder().decode(bytes.value)),
        );

        if (decision.kind === 'access-only') {
          scope.detach(async ({ log }) => {
            try {
              await decision.persist();
            } catch (error) {
              log.withError(error).withFields({ upstreamId: upstream.id }).warn('Failed to persist ChatGPT credential termination');
              throw error;
            }
          });
          return replay();
        }

        if (decision.kind === 'terminated') {
          scope.abort(call).discard();
          await decision.persist();
          const failed = localFailure(decision.error);
          return { http: failed.http, 'chatgpt.error': failed.outcome };
        }

        if (retried || scope.signal.aborted) return replay();

        scope.abort(call).discard();
        const fetcher = await scope.services.fetcher(upstream);
        const refreshed = await decision.refresh(fetcher, {
          images,
          signal: scope.signal,
          log: scope.log,
          onOrphanedPersistence: persistence => {
            scope.detach(async ({ log }) => {
              try {
                await persistence;
              } catch (error) {
                log.withError(error).withFields({ upstreamId: upstream.id }).warn('Failed to persist ChatGPT refreshed credentials');
                throw error;
              }
            });
          },
        });
        if (scope.signal.aborted) {
          return { http: null, 'http.error': { kind: 'abort', cause: scope.signal.reason } };
        }
        if (!refreshed.ok) {
          return { http: refreshed.failure.http, 'chatgpt.error': refreshed.failure.outcome };
        }
        auth = refreshed.value;
        retried = true;
      }
    },
  });
};
