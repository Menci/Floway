import type { ClaudeCodeService } from '../../../../service.ts';
import {
  abortedAnthropicError,
  rateLimitedAnthropicError,
  refreshFailedAnthropicError,
  unavailableAnthropicError,
} from '../lib/errors.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { setHeader, type Fetcher, type HttpHeaders, type HttpResponseFact } from '@floway-dev/http';
import { required, type Secret } from '@floway-dev/pipeline';
import type { UpstreamModelSnapshot, UpstreamOutcome, UpstreamSnapshot } from '@floway-dev/upstream';

export const createAuthorizeAndRetryStage = (service: ClaudeCodeService) => claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.authorize-and-retry',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
      },
      provides: { 'http.headers': required<HttpHeaders>() },
      consumes: [],
    },
    response: {
      needs: { http: required<HttpResponseFact | null>() },
      provides: {},
      consumes: [],
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
    },
  },
  async execute(facts, scope) {
    if (scope.signal.aborted) return abortedAnthropicError(scope.signal.reason);

    const { id } = facts.upstream;
    let resolvedFetcher: Promise<Fetcher> | undefined;
    const getFetcher = (): Promise<Fetcher> => {
      resolvedFetcher ??= scope.services.fetcher(facts.upstream);
      return resolvedFetcher;
    };
    const detachPersistence = (persistence: Promise<void>): void => {
      scope.detach(async ({ log }) => {
        try {
          await persistence;
        } catch (error) {
          log.withField('upstream_id', id).withError(error).warn('claude_code_refresh_token_persist_failed');
          throw error;
        }
      });
    };

    const auth = await service.authorize(
      id,
      facts.model.upstreamModelId,
      getFetcher,
      scope.signal,
      scope.log,
      detachPersistence,
    );
    if (auth.kind === 'aborted' || scope.signal.aborted) return abortedAnthropicError(scope.signal.reason);
    if (auth.kind === 'unavailable') return unavailableAnthropicError(auth.message);
    if (auth.kind === 'rate-limited') return rateLimitedAnthropicError(auth.reset, auth.retryAfterSeconds);
    if (auth.kind === 'refresh-failed') return refreshFailedAnthropicError(auth.error);

    const send = (authorization: Secret<string>) => scope.next({
      ...facts,
      'http.headers': setHeader(facts['http.headers'], 'authorization', authorization),
    });

    const first = send(auth.header);
    const answer = await first;
    if (auth.freshlyMinted || answer.http?.status !== 401 || scope.signal.aborted) return answer;

    scope.abort(first).discard();
    const refreshed = await service.refreshAfterUnauthorized(
      id,
      getFetcher,
      scope.signal,
      scope.log,
      detachPersistence,
    );
    if (refreshed.kind === 'aborted' || scope.signal.aborted) return abortedAnthropicError(scope.signal.reason);
    if (refreshed.kind === 'unavailable') return unavailableAnthropicError(refreshed.message);
    if (refreshed.kind === 'refresh-failed') return refreshFailedAnthropicError(refreshed.error);
    return await send(refreshed.header);
  },
});
