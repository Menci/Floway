import parseHttpDate from 'http-dates';

import type { DumpTranslationSnapshot } from '../../../../dump/accumulator.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import type {
  AttemptTarget,
  GatewayChatCoreOp,
  GatewayServices,
} from '../space.ts';
import {
  defineStep,
  err,
  getHeader,
  optional,
  required,
  service,
  type Result,
  type Scope,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  abortedHttpTransportFailure,
  abortedOperationError,
  UPSTREAM_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationError,
  type UpstreamModel,
  type UpstreamOperationError,
  type UpstreamOpMap,
  type UpstreamProtocolResponse,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface RunFailoverStageOptions {
  readonly name?: string;
}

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

const stripDialStartedAt = <TRes extends { readonly 'outbound.http.dialStartedAt'?: number }>(
  res: TRes,
): Omit<TRes, 'outbound.http.dialStartedAt'> => {
  const { 'outbound.http.dialStartedAt': _consumed, ...rest } = res;
  return rest;
};

interface FailoverAttemptOutput {
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
  readonly response: Result<unknown, OperationError<unknown>>;
}

const runFailoverLoop = async <
  TItem,
  TNextReq,
  TRes extends FailoverAttemptOutput,
>(
  items: readonly TItem[],
  stageName: string,
  scope: Pick<Scope, 'signal' | 'cancel'> & { readonly services: GatewayServices },
  next: (req: TNextReq) => Promise<TRes>,
  project: (item: TItem) => { readonly candidate: GatewayModelCandidate; readonly req: TNextReq },
): Promise<
  | Omit<TRes, 'outbound.http.dialStartedAt'>
  | {
    readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
    readonly response: Result<never, ReturnType<typeof abortedOperationError>>;
  }
> => {
  let selected: {
    readonly call: Promise<TRes>;
    readonly res: TRes;
    readonly candidate: GatewayModelCandidate;
    readonly translationSnapshot: DumpTranslationSnapshot | undefined;
  } | null = null;
  let earliestRetryTime: number | null = null;

  try {
    for (const item of items) {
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

      const { candidate, req: attemptReq } = project(item);
      scope.services.dump?.clearUpstreamTranslation();
      const call = next(attemptReq);
      const res = await call;

      // Any ok response ends candidate selection immediately.
      if (res.response.ok) {
        if (selected !== null) {
          scope.cancel(selected.call);
          selected = null;
        }
        scope.services.dump?.setUpstream(candidate.upstream.id);
        return stripDialStartedAt(res);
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
        translationSnapshot: scope.services.dump?.snapshotUpstreamTranslation(),
      };
      earliestRetryTime = time;
    }

    if (selected === null) {
      throw new Error(`Invariant broken: failover stage "${stageName}" exhausted candidates with neither success nor failure`);
    }

    const winner = selected;
    selected = null;

    if (!winner.res.response.ok && winner.res.response.error.kind === 'transport') {
      scope.cancel(winner.call);
      throw winner.res.response.error.error;
    }

    if (winner.translationSnapshot !== undefined) {
      scope.services.dump?.restoreUpstreamTranslation(winner.translationSnapshot);
    }
    if (!winner.res.response.ok) {
      const errorKind = winner.res['outbound.http.dialStartedAt'] !== undefined ? 'upstream' : 'gateway';
      scope.services.dump?.error(errorKind, winner.candidate.upstream.id);
    }
    return stripDialStartedAt(winner.res);
  } catch (error) {
    if (selected !== null) {
      scope.cancel(selected.call);
      selected = null;
    }
    throw error;
  }
};

const candidateAttemptFields = (candidate: GatewayModelCandidate) => ({
  upstream: candidate.upstream,
  model: candidate.model,
  ...(candidate.rules !== undefined ? { aliasRules: candidate.rules } : {}),
});

const RUN_FAILOVER_STAGE_NAME = 'gateway:run-failover';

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
      'outbound.http.dialStartedAt': optional<number>(),
    },
    consumes: ['outbound.http.dialStartedAt'],
  },
  shortCircuit: {
    'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
    response: required<Result<never, ReturnType<typeof abortedOperationError>>>(),
  },
  execute: async (req, scope) =>
    await runFailoverLoop(
      req.candidates,
      RUN_FAILOVER_STAGE_NAME,
      scope,
      scope.next,
      candidate => {
        const { candidates: _consumed, ...rest } = req;
        return {
          candidate,
          req: {
            ...rest,
            ...candidateAttemptFields(candidate),
          },
        };
      },
    ),
});

export const createRunChatFailoverStage = <Op extends GatewayChatCoreOp>(
  op: Op,
  options?: RunFailoverStageOptions,
) => {
  const stageName = options?.name ?? `gateway:${UPSTREAM_OPS[op].slug}:run-failover`;

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: {
        attemptTargets: required<readonly AttemptTarget<UpstreamOpMap[Op]['request']['payload']>[]>(),
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
      },
      provides: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        aliasRules: optional<AliasRules>(),
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
      },
      consumes: ['attemptTargets'],
    },
    response: {
      needs: {
        response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        'outbound.http.dialStartedAt': optional<number>(),
      },
      consumes: ['outbound.http.dialStartedAt'],
    },
    shortCircuit: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
    },
    execute: async (req, scope) =>
      await runFailoverLoop(
        req.attemptTargets,
        stageName,
        scope,
        scope.next,
        target => {
          const { attemptTargets: _consumed, ...rest } = req;
          return {
            candidate: target.candidate,
            req: {
              ...rest,
              ...candidateAttemptFields(target.candidate),
              payload: target.payload ?? rest.payload,
            },
          };
        },
      ),
  });
};
