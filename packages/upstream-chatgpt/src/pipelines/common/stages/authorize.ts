import type { ChatGPTService } from '../../../service.ts';
import { chatgptFactsFor, type ChatGPTAuthFact } from '../facts.ts';
import { formatError } from '../lib/error.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import {
  httpDialError,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const createAuthorizeStage = <Op extends UpstreamOperation>(
  service: ChatGPTService,
  options: { readonly images?: boolean } = {},
) => {
  const { defineStage } = chatgptFactsFor<Op>();
  const images = options.images ?? false;
  return defineStage({
    name: 'chatgpt.authorize',
    through: {
      request: {
        needs: { upstream: required<UpstreamSnapshot>() },
        provides: { 'chatgpt.auth': required<ChatGPTAuthFact>() },
        consumes: [],
      },
      response: { needs: {}, provides: {}, consumes: [] },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
      },
    },
    async execute(facts, scope) {
      if (scope.signal.aborted) {
        return { http: null, outcome: httpDialError({ kind: 'abort', cause: scope.signal.reason }, formatError) };
      }
      const fetcher = await scope.services.fetcher(facts.upstream);
      const auth = await service.authorize(facts.upstream, fetcher, {
        images,
        signal: scope.signal,
        log: scope.log,
        onOrphanedPersistence: persistence => {
          scope.detach(async ({ log }) => {
            try {
              await persistence;
            } catch (error) {
              log.withError(error).withFields({ upstreamId: facts.upstream.id }).warn('Failed to persist ChatGPT refreshed credentials');
              throw error;
            }
          });
        },
      });
      if (scope.signal.aborted) {
        return { http: null, outcome: httpDialError({ kind: 'abort', cause: scope.signal.reason }, formatError) };
      }
      if (!auth.ok) return auth.failure;
      return await scope.next({ ...facts, 'chatgpt.auth': auth.value });
    },
  });
};
