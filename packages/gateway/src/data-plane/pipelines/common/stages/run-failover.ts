import parseHttpDate from 'http-dates';

import type { DumpAccumulator } from '../../../../dump/accumulator.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import type { GatewayServices, UpstreamTranslationMeta } from '../space.ts';
import {
  defineStep,
  err,
  getHeader,
  optional,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  abortedHttpTransportFailure,
  abortedOperationError,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// RFC 9110 §10.2.3 Retry-After parsing: delta-seconds or HTTP-date.
// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
const retryTimeForHead = (headResult: Result<HttpResponseHead, HttpTransportFailure>): number | null => {
  if (!headResult.ok) return null;
  const raw = getHeader(headResult.value.headers, 'retry-after');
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

const applyDumpTranslation = (
  dump: DumpAccumulator | null,
  translation: UpstreamTranslationMeta | undefined,
): void => {
  if (dump === null || translation === undefined) return;
  dump.setUpstreamTargetApi(translation.targetApi);
  if (translation.errorEnvelope !== undefined) {
    dump.upstreamApiError(translation.errorEnvelope);
  }
};

const RUN_FAILOVER_STAGE_NAME = 'gateway:run-failover';

// Owns upstream candidate selection and exhaustion. Dump error attribution
// follows pipeline boundary position: stages upstream of `run-failover` stamp
// `'gateway'`, and exhausted attempts inside `run-failover` stamp `'upstream'`
// with the winning candidate's `upstream.id`. Per-attempt `upstreamTranslation`
// metadata is consumed here and stamped onto the dump collector strictly for
// the winning candidate.
export const runFailoverStage = defineStep({
  name: RUN_FAILOVER_STAGE_NAME,
  services: service<GatewayServices>(),
  request: {
    needs: { candidates: required<readonly GatewayModelCandidate[]>() },
    provides: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
    },
    consumes: ['candidates'],
  },
  response: {
    needs: {
      response: required<Result<unknown, OperationError<unknown>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      upstreamTranslation: optional<UpstreamTranslationMeta>(),
    },
    consumes: ['upstreamTranslation'],
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<never, ReturnType<typeof abortedOperationError>>>(),
  },
  execute: async (req, scope) => {
    const { candidates, ...rest } = req;
    type AttemptOutput = Awaited<ReturnType<typeof scope.next>>;
    let selected: {
      readonly call: Promise<AttemptOutput>;
      readonly res: AttemptOutput;
      readonly candidate: GatewayModelCandidate;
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
            'outbound.http.head': err(abortedHttpTransportFailure(scope.signal)),
            response: err(abortedOperationError(scope.signal)),
          };
        }

        const call = scope.next({
          ...rest,
          upstream: candidate.upstream,
          model: candidate.model,
          ...(candidate.rules !== undefined ? { aliasRules: candidate.rules } : {}),
        });
        const res = await call;

        // Any ok response ends candidate selection immediately.
        if (res.response.ok) {
          if (selected !== null) {
            scope.cancel(selected.call);
            selected = null;
          }
          const { upstreamTranslation, ...publicRes } = res;
          applyDumpTranslation(scope.services.dump, upstreamTranslation);
          scope.services.dump?.setUpstream(candidate.upstream.id);
          return publicRes;
        }

        const error = res.response.error;
        const headResult = res['outbound.http.head'];

        if (error.kind === 'aborted' || scope.signal.aborted) {
          if (selected !== null) {
            scope.cancel(selected.call);
            selected = null;
          }
          scope.cancel(call);
          return {
            'outbound.http.head': headResult.ok
              ? headResult
              : err(abortedHttpTransportFailure(scope.signal, error.kind === 'aborted' ? error.reason : undefined)),
            response: err(error.kind === 'aborted' ? error : abortedOperationError(scope.signal)),
          };
        }

        // Post-2xx mid-body transport failure: partial metering already ran inside
        // the attempt; halt failover immediately and rethrow the underlying error.
        if (
          error.kind === 'transport'
          && headResult.ok
          && headResult.value.status >= 200
          && headResult.value.status < 300
        ) {
          scope.cancel(call);
          throw error.error;
        }

        const time = error.kind === 'transport' ? null : retryTimeForHead(headResult);
        if (selected !== null && earliestRetryTime !== null && (time === null || time >= earliestRetryTime)) {
          scope.cancel(call);
          continue;
        }

        if (selected !== null) {
          scope.cancel(selected.call);
        }
        selected = {
          call,
          res,
          candidate,
        };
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

      const { upstreamTranslation, ...publicRes } = winner.res;
      applyDumpTranslation(scope.services.dump, upstreamTranslation);
      if (!publicRes.response.ok) {
        scope.services.dump?.error('upstream', winner.candidate.upstream.id);
      }
      return publicRes;
    } catch (error) {
      if (selected !== null) {
        scope.cancel(selected.call);
        selected = null;
      }
      throw error;
    }
  },
});
