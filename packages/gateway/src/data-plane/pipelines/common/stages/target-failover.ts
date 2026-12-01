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
  UpstreamPayload,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface AttemptTarget<Op extends UpstreamOperation> extends CandidateEntry {
  readonly payload: UpstreamPayload<Op>;
}

export interface TargetFailoverOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly shouldRetry?: (
    answer: {
      readonly http: HttpResponseFact | null;
      readonly outcome: ProtocolError;
    },
    target: AttemptTarget<Op>,
  ) => boolean;
}

interface RetainedFailure<Op extends UpstreamOperation, Answer> {
  readonly call: Promise<Answer>;
  readonly answer: Answer;
  readonly target: AttemptTarget<Op>;
  readonly retryAt: number | null;
}

export const createTargetFailoverStage = <Op extends UpstreamOperation>(
  options?: TargetFailoverOptions<Op>,
) => {
  const { defineStage } = gatewayFactsFor<Op>().extend<
    { attemptTargets: readonly AttemptTarget<Op>[] },
    object
  >();
  return defineStage({
    name: options?.name ?? 'target-failover',
    through: {
      request: {
        needs: {
          attemptTargets: required<readonly AttemptTarget<Op>[]>(),
        },
        provides: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          aliasRules: optional<AliasRules>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        consumes: ['attemptTargets'],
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
      const { attemptTargets, ...rest } = facts;
      if (attemptTargets.length === 0) {
        throw new Error('Failover requires at least one candidate');
      }

      type Answer = Awaited<ReturnType<typeof scope.next>>;
      let retained: RetainedFailure<Op, Answer> | undefined;

      try {
        for (const target of attemptTargets) {
          if (retained !== undefined && scope.signal.aborted) break;

          const call = scope.next({
            ...rest,
            upstream: target.upstream,
            model: target.model,
            payload: target.payload,
            ...(target.rules !== undefined ? { aliasRules: target.rules } : {}),
          });
          const answer = await call;

          if (answer.outcome.kind !== 'error') {
            if (retained !== undefined) {
              scope.abort(retained.call).discard();
              retained = undefined;
            }
            return {
              ...answer,
              candidate: identifySelectedCandidate(target, answer.candidate),
            };
          }

          if (scope.signal.aborted) {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = { call, answer, target, retryAt: null };
            break;
          }

          const shouldRetry = options?.shouldRetry?.(
            { http: answer.http, outcome: answer.outcome },
            target,
          ) ?? true;
          if (!shouldRetry) {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = { call, answer, target, retryAt: null };
            break;
          }

          const failure: RetainedFailure<Op, Answer> = {
            call,
            answer,
            target,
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
        const { answer, target } = retained;
        retained = undefined;
        return {
          ...answer,
          candidate: identifySelectedCandidate(target, answer.candidate),
        };
      } finally {
        if (retained !== undefined) {
          scope.abort(retained.call).discard();
        }
      }
    },
  });
};
