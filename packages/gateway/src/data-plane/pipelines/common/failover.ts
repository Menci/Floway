import parseHttpDate from 'http-dates';

import {
  defineGatewayOpFacts,
  type AttemptTarget,
  type GatewayOpRequestFacts,
  type GatewayOpResponseFacts,
  type GatewayServices,
} from './facts.ts';
import type { DumpTranslationSnapshot } from '../../../dump/accumulator.ts';
import type { GatewayModelCandidate } from '../../upstreams/resolution.ts';
import {
  getHeader,
  required,
  type Scope,
  type Stage,
} from '@floway-dev/pipeline';
import type {
  HttpResponseFact,
  UpstreamOp,
  UpstreamOutcome,
  UpstreamRequestPayload,
} from '@floway-dev/upstream';

export type FailoverSource = 'candidates' | 'attemptTargets';

export interface FailoverStageOptions {
  readonly name?: string;
  readonly source?: FailoverSource;
}

interface FailoverAnswer<Op extends UpstreamOp> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
}

// RFC 9110 §10.2.3 Retry-After parsing: delta-seconds or HTTP-date.
// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
const retryTimeForError = <Op extends UpstreamOp>(answer: FailoverAnswer<Op>): number | null => {
  if (answer.outcome.kind !== 'error') return null;
  const headers = answer.outcome.error.headers ?? answer.http?.headers;
  if (headers === undefined) return null;
  const raw = getHeader(headers, 'retry-after');
  if (raw === undefined) return null;
  const value = raw.trim();
  if (value.length === 0) return null;

  const now = Date.now();
  if (/^\d+(?:\.\d+)?$/.test(value)) {
    const time = now + Number(value) * 1000;
    return Number.isFinite(time) ? time : null;
  }
  try {
    return Math.max(now, parseHttpDate(value).getTime());
  } catch {
    // http-dates signals malformed input by throwing.
    return null;
  }
};

const runFailoverLoop = async <
  Op extends UpstreamOp,
  TItem,
  TNextFacts,
  TAnswer extends FailoverAnswer<Op>,
>(
  items: readonly TItem[],
  stageName: string,
  scope: Pick<Scope, 'signal' | 'cancel'> & { readonly services: GatewayServices },
  next: (facts: TNextFacts) => Promise<TAnswer>,
  project: (item: TItem) => { readonly candidate: GatewayModelCandidate; readonly facts: TNextFacts },
): Promise<TAnswer | FailoverAnswer<Op>> => {
  let selected: {
    readonly call: Promise<TAnswer>;
    readonly answer: TAnswer;
    readonly candidate: GatewayModelCandidate;
    readonly translationSnapshot: DumpTranslationSnapshot | undefined;
  } | null = null;
  let earliestRetryTime: number | null = null;

  try {
    for (const item of items) {
      if (scope.signal.aborted) {
        if (selected !== null) {
          const winner = selected;
          selected = null;
          if (winner.translationSnapshot !== undefined) {
            scope.services.dump?.restoreUpstreamTranslation(winner.translationSnapshot);
          }
          return winner.answer;
        }
        return {
          http: null,
          outcome: {
            kind: 'error',
            error: { source: 'local', body: null },
          } as UpstreamOutcome<Op>,
        };
      }

      const { candidate, facts: attemptFacts } = project(item);
      scope.services.dump?.clearUpstreamTranslation();
      const call = next(attemptFacts);
      const answer = await call;

      // Any non-error outcome (`stream` or `result`) ends candidate selection immediately.
      if (answer.outcome.kind !== 'error') {
        if (selected !== null) {
          scope.cancel(selected.call);
          selected = null;
        }
        scope.services.dump?.setUpstream(candidate.upstream.id);
        return answer;
      }

      if (scope.signal.aborted) {
        if (selected !== null) {
          scope.cancel(selected.call);
          selected = null;
        }
        return answer;
      }

      const time = retryTimeForError(answer);
      if (selected !== null && earliestRetryTime !== null && (time === null || time >= earliestRetryTime)) {
        scope.cancel(call);
        continue;
      }

      if (selected !== null) {
        scope.cancel(selected.call);
      }
      selected = {
        call,
        answer,
        candidate,
        translationSnapshot: scope.services.dump?.snapshotUpstreamTranslation(),
      };
      earliestRetryTime = time;
    }

    if (selected === null) {
      throw new Error(`Invariant broken: failover stage "${stageName}" exhausted candidates with neither success nor failure`);
    }

    const winner = selected;
    selected = null;
    if (winner.translationSnapshot !== undefined) {
      scope.services.dump?.restoreUpstreamTranslation(winner.translationSnapshot);
    }
    if (winner.answer.outcome.kind === 'error') {
      const errorKind = winner.answer.outcome.error.source === 'upstream' ? 'upstream' : 'gateway';
      scope.services.dump?.error(errorKind, winner.candidate.upstream.id);
    }
    return winner.answer;
  } catch (error) {
    if (selected !== null) {
      scope.cancel(selected.call);
      selected = null;
    }
    throw error;
  }
};

export const createFailoverStage = <Op extends UpstreamOp>(
  options: FailoverStageOptions = {},
): Stage<GatewayOpRequestFacts<Op>, GatewayOpResponseFacts<Op>, GatewayServices> => {
  const space = defineGatewayOpFacts<Op>();
  const source = options.source ?? 'candidates';
  const stageName = options.name ?? `gateway:failover:${source}`;

  if (source === 'attemptTargets') {
    return space.defineStage({
      name: stageName,
      needs: {
        attemptTargets: required,
        payload: required,
      },
      through: {
        request: {
          provides: {
            attemptTarget: required,
            candidate: required,
            upstream: required,
            model: required,
            payload: required,
          },
          consumes: ['attemptTargets'],
        },
        response: {
          needs: {
            http: required,
            outcome: required,
          },
        },
      },
      returns: {
        http: required,
        outcome: required,
      },
      execute: async (facts, scope) => {
        const { attemptTargets, ...rest } = facts;
        return await runFailoverLoop<Op, AttemptTarget, typeof rest & {
          attemptTarget: AttemptTarget;
          candidate: GatewayModelCandidate;
          upstream: GatewayModelCandidate['upstream'];
          model: GatewayModelCandidate['model'];
          payload: UpstreamRequestPayload<Op>;
        }, Awaited<ReturnType<typeof scope.next>>>(
          attemptTargets,
          stageName,
          scope,
          scope.next,
          target => ({
            candidate: target.candidate,
            facts: {
              ...rest,
              attemptTarget: target,
              candidate: target.candidate,
              upstream: target.candidate.upstream,
              model: target.candidate.model,
              payload: target.payload !== undefined
                ? (target.payload as UpstreamRequestPayload<Op>)
                : rest.payload,
            },
          }),
        );
      },
    });
  }

  return space.defineStage({
    name: stageName,
    needs: { candidates: required },
    through: {
      request: {
        provides: {
          candidate: required,
          upstream: required,
          model: required,
        },
        consumes: ['candidates'],
      },
      response: {
        needs: {
          http: required,
          outcome: required,
        },
      },
    },
    returns: {
      http: required,
      outcome: required,
    },
    execute: async (facts, scope) => {
      const { candidates, ...rest } = facts;
      return await runFailoverLoop<Op, GatewayModelCandidate, typeof rest & {
        candidate: GatewayModelCandidate;
        upstream: GatewayModelCandidate['upstream'];
        model: GatewayModelCandidate['model'];
      }, Awaited<ReturnType<typeof scope.next>>>(
        candidates,
        stageName,
        scope,
        scope.next,
        candidate => ({
          candidate,
          facts: {
            ...rest,
            candidate,
            upstream: candidate.upstream,
            model: candidate.model,
          },
        }),
      );
    },
  });
};
