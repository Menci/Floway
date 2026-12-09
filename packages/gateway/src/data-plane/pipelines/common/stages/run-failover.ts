import parseHttpDate from 'http-dates';

import type { DumpTranslationSnapshot } from '../../../../dump/accumulator.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import type {
  GatewayChatCoreOp,
  GatewayChatCoreOpBaseRequest,
  GatewayCoreOpBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../space.ts';
import {
  defineSpace,
  err,
  getHeader,
  optional,
  required,
  type KeySpec,
  type PassthroughRequest,
  type PickSpec,
  type Result,
  type Scope,
  type Step,
} from '@floway-dev/pipeline';
import {
  abortedHttpTransportFailure,
  abortedOperationError,
  UPSTREAM_OP_SLUG,
  type HttpResponseHead,
  type HttpTransportFailure,
  type UpstreamOp,
  type UpstreamOperationError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface RunFailoverStageOptions {
  readonly name?: string;
}

interface FailoverResponse<Op extends UpstreamOp> {
  readonly response: Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>;
  readonly 'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
  readonly 'outbound.http.dialStartedAt'?: number;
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

const runFailoverLoop = async <
  Op extends UpstreamOp,
  TItem,
  TNextReq,
  TRes extends FailoverResponse<Op>,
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
    readonly response: Result<never, UpstreamOperationError<Op>>;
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

type Presence = typeof required | typeof optional;
type Simplify<T> = { [K in keyof T]: T[K] } & {};
type ExactKeySpec<T, Spec> = KeySpec<T> & {
  readonly [K in keyof Spec]?: K extends keyof T ? Presence : never;
};
type RequiredSpecKeys<T, Spec extends KeySpec<T>> = {
  [K in keyof Spec & keyof T]-?: [Spec[K]] extends [typeof required] ? K : never;
}[keyof Spec & keyof T];
type OptionalSpecKeys<T, Spec extends KeySpec<T>> = {
  [K in keyof Spec & keyof T]-?: [Spec[K]] extends [typeof optional] ? K : never;
}[keyof Spec & keyof T];
type HandoffValue<NeedT, ProvideT, Provides, K> =
  K extends keyof Provides & keyof ProvideT
    ? ProvideT[K]
    : K extends keyof NeedT ? NeedT[K] : never;
type StepHandoff<
  NeedT,
  Needs extends KeySpec<NeedT>,
  ProvideT,
  Provides extends KeySpec<ProvideT>,
  Consumes extends readonly string[],
  ReqKeys = RequiredSpecKeys<ProvideT, Provides> | Exclude<RequiredSpecKeys<NeedT, Needs>, Consumes[number]>,
> = Simplify<
  { [K in ReqKeys & PropertyKey]: HandoffValue<NeedT, ProvideT, Provides, K> }
  & {
    [K in Exclude<
      OptionalSpecKeys<ProvideT, Provides> | Exclude<OptionalSpecKeys<NeedT, Needs>, Consumes[number]>,
      ReqKeys
    >]?: HandoffValue<NeedT, ProvideT, Provides, K>;
  }
  & { [K in Exclude<Consumes[number], keyof Provides & string>]?: never }
>;

const candidateAttemptFields = (candidate: GatewayModelCandidate) => ({
  upstream: candidate.upstream,
  model: candidate.model,
  ...(candidate.rules !== undefined ? { aliasRules: candidate.rules } : {}),
});

const defineFailoverStepFor = <
  Op extends UpstreamOp,
  TReq extends GatewayCoreOpBaseRequest<Op>,
>(
  op: Op,
  options: RunFailoverStageOptions | undefined,
) => <
  const ReqNeeds extends ExactKeySpec<TReq, ReqNeeds>,
  const ReqProvides extends ExactKeySpec<TReq, ReqProvides>,
  const ReqConsumes extends readonly (keyof TReq & string)[],
  TItem,
>(config: {
  readonly request: {
    readonly needs: ReqNeeds;
    readonly provides: ReqProvides;
    readonly consumes: ReqConsumes;
  };
  readonly items: (req: PassthroughRequest<PickSpec<TReq, ReqNeeds>>) => readonly TItem[];
  readonly project: (
    req: PassthroughRequest<PickSpec<TReq, ReqNeeds>>,
    item: TItem,
  ) => {
    readonly candidate: GatewayModelCandidate;
    readonly req: PassthroughRequest<StepHandoff<TReq, ReqNeeds, TReq, ReqProvides, ReqConsumes>>;
  };
}): Step<TReq, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = defineSpace<TReq, GatewayCoreOpResponse<Op>, GatewayServices>();
  const stageName = options?.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:run-failover`;

  return space.stage.step({
    name: stageName,
    request: config.request,
    response: {
      needs: {
        response: required,
        'outbound.http.head': required,
        'outbound.http.dialStartedAt': optional,
      },
      consumes: ['outbound.http.dialStartedAt'],
    },
    shortCircuit: {
      'outbound.http.head': required,
      response: required,
    },
    execute: async (req, scope) =>
      await runFailoverLoop(
        config.items(req),
        stageName,
        scope,
        scope.next,
        item => config.project(req, item),
      ),
  });
};

export const createRunFailoverStage = <Op extends UpstreamOp>(
  op: Op,
  options?: RunFailoverStageOptions,
): Step<GatewayCoreOpBaseRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> =>
  defineFailoverStepFor<Op, GatewayCoreOpBaseRequest<Op>>(op, options)({
    request: {
      needs: { candidates: required },
      provides: {
        upstream: required,
        model: required,
        aliasRules: optional,
      },
      consumes: ['candidates'],
    },
    items: req => req.candidates,
    project: (req, candidate) => {
      const { candidates: _consumed, ...rest } = req;
      return {
        candidate,
        req: {
          ...rest,
          ...candidateAttemptFields(candidate),
        },
      };
    },
  });

export const createRunChatFailoverStage = <Op extends GatewayChatCoreOp>(
  op: Op,
  options?: RunFailoverStageOptions,
): Step<GatewayChatCoreOpBaseRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> =>
  defineFailoverStepFor<Op, GatewayChatCoreOpBaseRequest<Op>>(op, options)({
    request: {
      needs: {
        attemptTargets: required,
        payload: required,
      },
      provides: {
        upstream: required,
        model: required,
        aliasRules: optional,
        payload: required,
      },
      consumes: ['attemptTargets'],
    },
    items: req => req.attemptTargets,
    project: (req, target) => {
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
  });
