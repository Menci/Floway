import { gatewayFactsFor, type CandidateEntry, type SelectedCandidate } from '../facts.ts';
import { identifySelectedCandidate, retryAtFromHttp } from '../lib/failover.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  ProtocolError,
  UpstreamModelSnapshot,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface FailoverOptions {
  readonly name?: string;
  readonly shouldRetry?: (
    answer: {
      readonly http: HttpResponseFact | null;
      readonly outcome: ProtocolError;
    },
    candidate: CandidateEntry,
  ) => boolean;
}

interface RetainedFailure<Answer> {
  readonly call: Promise<Answer>;
  readonly answer: Answer;
  readonly candidate: CandidateEntry;
  readonly retryAt: number | null;
}

export const createFailoverStage = <Op extends UpstreamOperation>(
  options?: FailoverOptions,
) => {
  const { defineStage } = gatewayFactsFor<Op>();
  return defineStage({
    name: options?.name ?? 'failover',
    through: {
      request: {
        needs: {
          candidates: required<readonly CandidateEntry[]>(),
        },
        provides: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          aliasRules: optional<AliasRules>(),
        },
        consumes: ['candidates'],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
          candidate: optional<SelectedCandidate>(),
        },
        provides: {
          candidate: required<SelectedCandidate>(),
        },
        consumes: [],
      },
    },
    async execute(facts, scope) {
      const { candidates, ...rest } = facts;
      if (candidates.length === 0) {
        throw new Error('Failover requires at least one candidate');
      }

      type Answer = Awaited<ReturnType<typeof scope.next>>;
      let retained: RetainedFailure<Answer> | undefined;

      try {
        for (const candidate of candidates) {
          if (retained !== undefined && scope.signal.aborted) break;

          const call = scope.next({
            ...rest,
            upstream: candidate.upstream,
            model: candidate.model,
            ...(candidate.rules !== undefined ? { aliasRules: candidate.rules } : {}),
          });
          const answer = await call;

          if (answer.outcome.kind !== 'error') {
            if (retained !== undefined) {
              scope.abort(retained.call).discard();
              retained = undefined;
            }
            return {
              ...answer,
              candidate: identifySelectedCandidate(candidate, answer.candidate),
            };
          }

          if (scope.signal.aborted) {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = { call, answer, candidate, retryAt: null };
            break;
          }

          const shouldRetry = options?.shouldRetry?.(
            { http: answer.http, outcome: answer.outcome },
            candidate,
          ) ?? true;
          if (!shouldRetry) {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = { call, answer, candidate, retryAt: null };
            break;
          }

          const failure: RetainedFailure<Answer> = {
            call,
            answer,
            candidate,
            retryAt: retryAtFromHttp(answer.http),
          };
          if (retained?.retryAt != null && (failure.retryAt === null || retained.retryAt <= failure.retryAt)) {
            scope.abort(failure.call).discard();
          } else {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = failure;
          }
        }

        if (retained === undefined) {
          throw new Error('Failover requires at least one candidate');
        }
        const { answer, candidate } = retained;
        retained = undefined;
        return {
          ...answer,
          candidate: identifySelectedCandidate(candidate, answer.candidate),
        };
      } finally {
        if (retained !== undefined) {
          scope.abort(retained.call).discard();
        }
      }
    },
  });
};
