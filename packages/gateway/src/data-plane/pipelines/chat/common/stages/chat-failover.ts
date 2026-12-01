import type { SelectedCandidate } from '../../../common/facts.ts';
import { retryAtFromHttp } from '../../../common/lib/failover.ts';
import { chatFactsFor, type ChatAttemptTarget } from '../facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  ChatTargetApi,
  ProtocolError,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ChatFailoverOptions<Op extends ChatTargetApi> {
  readonly name?: string;
  readonly shouldRetry?: (
    answer: {
      readonly http: HttpResponseFact | null;
      readonly outcome: ProtocolError;
    },
    target: ChatAttemptTarget<Op>,
  ) => boolean;
}

interface RetainedFailure<Answer, Op extends ChatTargetApi> {
  readonly call: Promise<Answer>;
  readonly answer: Answer;
  readonly target: ChatAttemptTarget<Op>;
  readonly retryAt: number | null;
}

const identifySelectedCandidate = <Op extends ChatTargetApi>(
  source: Op,
  attempt: ChatAttemptTarget<Op>,
): SelectedCandidate => ({
  upstream: attempt.upstream,
  model: attempt.model,
  ...(attempt.rules !== undefined ? { aliasRules: attempt.rules } : {}),
  ...(attempt.operation !== source ? { targetApi: attempt.operation } : {}),
});

export const createChatFailoverStage = <Op extends ChatTargetApi>(
  source: Op,
  options?: ChatFailoverOptions<Op>,
) => {
  const { defineStage } = chatFactsFor<Op>();
  return defineStage({
    name: options?.name ?? `${source}.failover`,
    through: {
      request: {
        needs: {
          payload: required<UpstreamPayload<Op>>(),
          targets: required<readonly ChatAttemptTarget<Op>[]>(),
        },
        provides: {
          upstream: required<UpstreamSnapshot>(),
          model: required<UpstreamModelSnapshot>(),
          aliasRules: optional<AliasRules>(),
          target: required<ChatTargetApi>(),
          payload: required<UpstreamPayload<Op>>(),
        },
        consumes: ['targets'],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<Op>>(),
        },
        provides: {
          candidate: required<SelectedCandidate>(),
        },
        consumes: [],
      },
    },
    async execute(facts, scope) {
      const { targets, ...rest } = facts;
      if (targets.length === 0) {
        throw new Error('Chat failover requires at least one attempt target');
      }

      type Answer = Awaited<ReturnType<typeof scope.next>>;
      let retained: RetainedFailure<Answer, Op> | undefined;

      try {
        for (const attempt of targets) {
          if (retained !== undefined && scope.signal.aborted) break;

          const call = scope.next({
            ...rest,
            upstream: attempt.upstream,
            model: attempt.model,
            ...(attempt.rules !== undefined ? { aliasRules: attempt.rules } : {}),
            target: attempt.operation,
            payload: attempt.payload,
          });
          const answer = await call;

          if (answer.outcome.kind !== 'error') {
            if (retained !== undefined) {
              scope.abort(retained.call).discard();
              retained = undefined;
            }
            return {
              ...answer,
              candidate: identifySelectedCandidate(source, attempt),
            };
          }

          if (scope.signal.aborted) {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = { call, answer, target: attempt, retryAt: null };
            break;
          }

          const shouldRetry = options?.shouldRetry?.(
            { http: answer.http, outcome: answer.outcome },
            attempt,
          ) ?? true;
          if (!shouldRetry) {
            if (retained !== undefined) scope.abort(retained.call).discard();
            retained = { call, answer, target: attempt, retryAt: null };
            break;
          }

          const failure: RetainedFailure<Answer, Op> = {
            call,
            answer,
            target: attempt,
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
          throw new Error('Chat failover requires at least one attempt target');
        }
        const { answer, target: attempt } = retained;
        retained = undefined;
        return {
          ...answer,
          candidate: identifySelectedCandidate(source, attempt),
        };
      } finally {
        if (retained !== undefined) {
          scope.abort(retained.call).discard();
        }
      }
    },
  });
};
