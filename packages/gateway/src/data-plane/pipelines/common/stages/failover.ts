import parseHttpDate from 'http-dates';

import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type SelectedCandidate } from '../facts.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { ProtocolError, UpstreamOperation, UpstreamOutcome } from '@floway-dev/upstream';

export interface FailoverEmptyCandidatesContext {
  readonly requestedModel: string;
  readonly sawModel: boolean;
}

export interface FailoverStageOptions {
  readonly name?: string;
  readonly onEmptyCandidates?: (context: FailoverEmptyCandidatesContext) => ProtocolError;
}

// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
const retryAfterTimeMs = (http: HttpResponseFact | null, error: ProtocolError): number | null => {
  const raw = (error.headers !== undefined ? getHeader(error.headers, 'retry-after') : undefined)
    ?? (http !== null ? getHeader(http.headers, 'retry-after') : undefined);
  const value = raw?.trim();
  if (!value) return null;
  const now = Date.now();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const time = now + Number(value) * 1000;
    return Number.isFinite(time) ? time : null;
  }
  try {
    return Math.max(now, parseHttpDate(value).getTime());
  } catch {
    return null;
  }
};

const defaultEmptyCandidatesError = ({ requestedModel, sawModel }: FailoverEmptyCandidatesContext): ProtocolError => ({
  source: 'local',
  status: sawModel ? 400 : 404,
  body: {
    error: {
      type: sawModel ? 'invalid_request_error' : 'not_found_error',
      message: sawModel
        ? `Model ${requestedModel} does not support this endpoint.`
        : `Model ${requestedModel} is not available on any configured upstream.`,
    },
  },
});

const mergeSelectedCandidate = (
  inner: SelectedCandidate | undefined,
  candidate: ModelCandidate,
): SelectedCandidate => ({
  upstream: inner?.upstream ?? candidate.upstream,
  model: inner?.model ?? candidate.model,
  ...(inner?.targetApi !== undefined ? { targetApi: inner.targetApi } : {}),
  ...(inner?.rules !== undefined
    ? { rules: inner.rules }
    : candidate.rules !== undefined ? { rules: candidate.rules } : {}),
});

export const createFailoverStage = <Op extends UpstreamOperation>(
  options?: FailoverStageOptions,
) => gatewayOperationFacts<Op>().defineStage({
  name: options?.name ?? 'failover',
  through: {
    request: {
      needs: {
        candidates: required<readonly ModelCandidate[]>(),
        sawModel: required<boolean>(),
        requestedModel: required<string>(),
      },
      provides: {
        candidate: required<ModelCandidate>(),
      },
      consumes: ['candidates', 'sawModel'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        selectedCandidate: optional<SelectedCandidate>(),
      },
      provides: {
        selectedCandidate: required<SelectedCandidate>(),
      },
    },
  },
  return: {
    provides: {
      http: required<HttpResponseFact | null>(),
      outcome: required<UpstreamOutcome<Op>>(),
    },
  },
  execute: async (facts, scope) => {
    if (facts.candidates.length === 0) {
      const error = (options?.onEmptyCandidates ?? defaultEmptyCandidatesError)({
        requestedModel: facts.requestedModel,
        sawModel: facts.sawModel,
      });
      return {
        http: null,
        outcome: { kind: 'error', error },
      };
    }

    const { candidates, sawModel: _sawModel, ...forward } = facts;

    interface RetainedFailure<Ans> {
      readonly call: Promise<Ans>;
      readonly answer: Ans;
      readonly candidate: ModelCandidate;
      readonly retryAfterMs: number | null;
    }

    type AttemptAnswer = Awaited<ReturnType<typeof scope.next>>;
    let bestFailure: RetainedFailure<AttemptAnswer> | undefined;

    try {
      for (const candidate of candidates) {
        if (scope.signal.aborted) break;

        const call = scope.next({ ...forward, candidate });
        const answer = await call;

        if (answer.outcome.kind !== 'error') {
          if (bestFailure !== undefined) {
            scope.abort(bestFailure.call).discard();
          }
          return {
            ...answer,
            selectedCandidate: mergeSelectedCandidate(answer.selectedCandidate, candidate),
          };
        }

        const time = retryAfterTimeMs(answer.http, answer.outcome.error);
        if (
          bestFailure !== undefined
          && bestFailure.retryAfterMs !== null
          && (time === null || time >= bestFailure.retryAfterMs)
        ) {
          scope.abort(call).discard();
          continue;
        }

        if (bestFailure !== undefined) {
          scope.abort(bestFailure.call).discard();
        }
        bestFailure = { call, answer, candidate, retryAfterMs: time };
      }
    } catch (panic) {
      if (bestFailure !== undefined) {
        scope.abort(bestFailure.call).discard();
      }
      throw panic;
    }

    if (bestFailure === undefined) {
      return {
        http: null,
        outcome: {
          kind: 'error',
          error: {
            source: 'local',
            status: 499,
            body: {
              error: {
                type: 'cancelled',
                message: 'Request aborted before upstream attempt.',
              },
            },
          },
        },
      };
    }

    return {
      ...bestFailure.answer,
      selectedCandidate: mergeSelectedCandidate(bestFailure.answer.selectedCandidate, bestFailure.candidate),
    };
  },
});
