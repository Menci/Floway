import type { SelectedCandidate } from '../../../common/facts.ts';
import { retryAtFromHttp } from '../../../common/lib/failover.ts';
import {
  openaiResponsesCompactSpace,
  type CompactAttemptTarget,
} from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type { CanonicalOpenAIResponsesCompactPayload } from '@floway-dev/protocols/openai-responses';
import type {
  ChatTargetApi,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

const { defineStage } = openaiResponsesCompactSpace;

interface RetainedFailure<Answer> {
  readonly call: Promise<Answer>;
  readonly answer: Answer;
  readonly target: CompactAttemptTarget;
  readonly retryAt: number | null;
}

const identifyCompactCandidate = (attempt: CompactAttemptTarget): SelectedCandidate => ({
  upstream: attempt.upstream,
  model: attempt.model,
  ...(attempt.rules !== undefined ? { aliasRules: attempt.rules } : {}),
  ...(attempt.operation !== 'openaiResponses' ? { targetApi: attempt.operation } : {}),
});

export const failoverOpenAIResponsesCompact = defineStage({
  name: 'openaiResponsesCompact.failover',
  through: {
    request: {
      needs: {
        compactTargets: required<readonly CompactAttemptTarget[]>(),
      },
      provides: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModelSnapshot>(),
        aliasRules: optional<AliasRules>(),
        target: required<ChatTargetApi>(),
        payload: required<CanonicalOpenAIResponsesCompactPayload>(),
      },
      consumes: ['compactTargets'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponsesCompact'>>(),
      },
      provides: {
        candidate: required<SelectedCandidate>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const { compactTargets, ...rest } = facts;
    if (compactTargets.length === 0) {
      throw new Error('OpenAI Responses compact failover requires at least one attempt target');
    }

    type Answer = Awaited<ReturnType<typeof scope.next>>;
    let retained: RetainedFailure<Answer> | undefined;

    try {
      for (const attempt of compactTargets) {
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
            candidate: identifyCompactCandidate(attempt),
          };
        }

        if (scope.signal.aborted) {
          if (retained !== undefined) scope.abort(retained.call).discard();
          retained = { call, answer, target: attempt, retryAt: null };
          break;
        }

        const failure: RetainedFailure<Answer> = {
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
        throw new Error('OpenAI Responses compact failover requires at least one attempt target');
      }
      const { answer, target: attempt } = retained;
      retained = undefined;
      return {
        ...answer,
        candidate: identifyCompactCandidate(attempt),
      };
    } finally {
      if (retained !== undefined) {
        scope.abort(retained.call).discard();
      }
    }
  },
});
