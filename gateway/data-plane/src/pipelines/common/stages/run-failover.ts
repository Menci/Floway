import parseHttpDate from 'http-dates';

import type { GatewayServices } from '../space.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import {
  defineStep,
  err,
  getHeader,
  optional,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import {
  abortedError,
  type HttpResponseHead,
  type OperationError,
  type OperationOk,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// RFC 9110 §10.2.3 Retry-After parsing: delta-seconds or HTTP-date.
// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
const retryTimeForHead = (head: HttpResponseHead): number | null => {
  const raw = getHeader(head.headers, 'retry-after');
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

const RUN_FAILOVER_STAGE_NAME = 'gateway:run-failover';

// Owns upstream candidate selection and exhaustion. Each attempt tracks
// whether an upstream dispatch failure occurred so winning exhausted errors
// are attributed to `'upstream'` only when the attempt actually failed at
// `dispatch-upstream`, and `'gateway'` when a gateway-owned stage below
// `run-failover` rejected the request locally.
export const runFailoverStage = defineStep({
  name: RUN_FAILOVER_STAGE_NAME,
  services: service<GatewayServices>(),
  request: {
    needs: { candidates: required<readonly GatewayModelCandidate[]>() },
    provides: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
    consumes: ['candidates'],
  },
  response: {
    needs: {
      response: required<Result<OperationOk<unknown>, OperationError<unknown>>>(),
      attemptCommitted: optional<boolean>(),
    },
    consumes: ['attemptCommitted'],
  },
  shortCircuit: {
    response: required<Result<never, OperationError<never>>>(),
  },
  execute: async (req, scope) => {
    const { candidates, ...rest } = req;
    const dump = scope.services.dump;
    type AttemptOutput = Awaited<ReturnType<typeof scope.next>>;
    let selected: {
      readonly call: Promise<AttemptOutput>;
      readonly res: Omit<AttemptOutput, 'attemptCommitted'>;
      readonly upstreamErrorId: string | null;
    } | null = null;
    let earliestRetryTime: number | null = null;

    try {
      for (const candidate of candidates) {
        if (scope.signal.aborted) {
          if (selected !== null) {
            scope.cancel(selected.call);
            selected = null;
          }
          return {
            response: abortedError(scope.signal),
          };
        }

        dump?.beginFailoverAttempt();
        const call = scope.next({
          ...rest,
          candidate,
          upstream: candidate.upstream,
          model: candidate.model,
        });
        const { attemptCommitted, ...res } = await call;
        const upstreamErrorId = dump?.consumeFailoverAttemptUpstreamError() ?? null;

        // Any ok response ends candidate selection immediately.
        if (res.response.ok) {
          if (selected !== null) {
            scope.cancel(selected.call);
            selected = null;
          }
          dump?.setUpstream(candidate.upstream.id);
          return res;
        }

        const error = res.response.error;

        if (error.kind === 'aborted' || scope.signal.aborted) {
          if (selected !== null) {
            scope.cancel(selected.call);
            selected = null;
          }
          scope.cancel(call);
          return {
            response: error.kind === 'aborted' ? err(error) : abortedError(scope.signal),
          };
        }

        // Post-2xx mid-body transport failure: partial metering already ran inside
        // the attempt; halt failover immediately and rethrow the underlying error.
        if (
          error.kind === 'transport'
          && error.head !== undefined
          && error.head.status >= 200
          && error.head.status < 300
        ) {
          scope.cancel(call);
          throw error.error;
        }

        const time = error.kind === 'transport' ? null : retryTimeForHead(error.head);
        if (!attemptCommitted && selected !== null && earliestRetryTime !== null && (time === null || time >= earliestRetryTime)) {
          scope.cancel(call);
          continue;
        }

        if (selected !== null) {
          scope.cancel(selected.call);
        }
        selected = {
          call,
          res,
          upstreamErrorId,
        };
        // Keep this failure, even if an earlier candidate had a shorter Retry-After.
        if (attemptCommitted) break;
        earliestRetryTime = time;
      }

      if (selected === null) {
        throw new Error(`Invariant broken: failover stage "${RUN_FAILOVER_STAGE_NAME}" exhausted candidates with neither success nor failure`);
      }

      const winner = selected;
      selected = null;

      if (!winner.res.response.ok && winner.res.response.error.kind === 'transport') {
        scope.cancel(winner.call);
        throw winner.res.response.error.error;
      }

      if (!winner.res.response.ok) {
        if (winner.upstreamErrorId !== null) {
          dump?.error('upstream', winner.upstreamErrorId);
        } else {
          dump?.error('gateway');
        }
      }
      return winner.res;
    } catch (error) {
      if (selected !== null) {
        scope.cancel(selected.call);
        selected = null;
      }
      throw error;
    }
  },
});
