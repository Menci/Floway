import parseHttpDate from 'http-dates';

import type { DumpTranslationSnapshot } from '../../../../dump/accumulator.ts';
import type { GatewayModelCandidate } from '../../../upstreams/resolution.ts';
import {
  gatewayChatCoreSpace,
  gatewayCoreSpace,
  type AttemptTarget,
  type GatewayChatCoreOp,
  type GatewayChatCoreOpRequest,
  type GatewayCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
} from '../space.ts';
import {
  err,
  getHeader,
  required,
  type Result,
  type Scope,
  type Step,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
  type HttpResponseHead,
  type ProtocolError,
  type UpstreamOp,
  type UpstreamProtocolResponse,
  type UpstreamRequestPayload,
} from '@floway-dev/upstream';

export type FailoverSource = 'candidates' | 'attemptTargets';

export interface RunFailoverStageOptions {
  readonly name?: string;
  readonly source?: FailoverSource;
}

interface FailoverResponse<Op extends UpstreamOp> {
  readonly 'http.head': HttpResponseHead | null;
  readonly response: Result<UpstreamProtocolResponse<Op>, ProtocolError>;
}

// RFC 9110 §10.2.3 Retry-After parsing: delta-seconds or HTTP-date.
// https://www.rfc-editor.org/rfc/rfc9110.html#section-10.2.3
const retryTimeForError = <Op extends UpstreamOp>(res: FailoverResponse<Op>): number | null => {
  if (res.response.ok) return null;
  const headers = res.response.error.headers ?? res['http.head']?.headers;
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
  TNextReq,
  TRes extends FailoverResponse<Op>,
>(
  items: readonly TItem[],
  stageName: string,
  scope: Pick<Scope, 'signal' | 'cancel'> & { readonly services: GatewayServices },
  next: (req: TNextReq) => Promise<TRes>,
  project: (item: TItem) => { readonly candidate: GatewayModelCandidate; readonly req: TNextReq },
): Promise<TRes | FailoverResponse<Op>> => {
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
          const winner = selected;
          selected = null;
          if (winner.translationSnapshot !== undefined) {
            scope.services.dump?.restoreUpstreamTranslation(winner.translationSnapshot);
          }
          return winner.res;
        }
        return {
          'http.head': null,
          response: err({ source: 'local', body: { kind: 'none' } }),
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
        return res;
      }

      if (scope.signal.aborted) {
        if (selected !== null) {
          scope.cancel(selected.call);
          selected = null;
        }
        return res;
      }

      const time = retryTimeForError(res);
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
    if (winner.translationSnapshot !== undefined) {
      scope.services.dump?.restoreUpstreamTranslation(winner.translationSnapshot);
    }
    if (!winner.res.response.ok) {
      const errorKind = winner.res.response.error.source === 'upstream' ? 'upstream' : 'gateway';
      scope.services.dump?.error(errorKind, winner.candidate.upstream.id);
    }
    return winner.res;
  } catch (error) {
    if (selected !== null) {
      scope.cancel(selected.call);
      selected = null;
    }
    throw error;
  }
};

export function createRunFailoverStage<Op extends GatewayChatCoreOp>(
  op: Op,
  options: { readonly name?: string; readonly source: 'attemptTargets' },
): Step<GatewayChatCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices>;
export function createRunFailoverStage<Op extends UpstreamOp>(
  op: Op,
  options?: { readonly name?: string; readonly source?: 'candidates' },
): Step<GatewayCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices>;
export function createRunFailoverStage<Op extends UpstreamOp>(
  op: Op,
  options: RunFailoverStageOptions = {},
): Step<GatewayCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> {
  const source = options.source ?? 'candidates';
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:run-failover`;

  if (source === 'attemptTargets') {
    const chatSpace = gatewayChatCoreSpace(op as GatewayChatCoreOp);
    return chatSpace.stage.step({
      name: stageName,
      request: {
        needs: {
          attemptTargets: required,
          payload: required,
        },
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
          'http.head': required,
          response: required,
        },
      },
      shortCircuit: {
        'http.head': required,
        response: required,
      },
      execute: async (req, scope) => {
        const { attemptTargets, ...rest } = req;
        return await runFailoverLoop<GatewayChatCoreOp, AttemptTarget<UpstreamRequestPayload<GatewayChatCoreOp>>, typeof rest & {
          attemptTarget: AttemptTarget<UpstreamRequestPayload<GatewayChatCoreOp>>;
          candidate: GatewayModelCandidate;
          upstream: GatewayModelCandidate['upstream'];
          model: GatewayModelCandidate['model'];
          payload: UpstreamRequestPayload<GatewayChatCoreOp>;
        }, Awaited<ReturnType<typeof scope.next>>>(
          attemptTargets,
          stageName,
          scope,
          scope.next,
          target => ({
            candidate: target.candidate,
            req: {
              ...rest,
              attemptTarget: target,
              candidate: target.candidate,
              upstream: target.candidate.upstream,
              model: target.candidate.model,
              payload: target.payload ?? rest.payload,
            },
          }),
        );
      },
    }) as unknown as Step<GatewayCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices>;
  }

  const space = gatewayCoreSpace(op);
  return space.stage.step({
    name: stageName,
    request: {
      needs: { candidates: required },
      provides: {
        candidate: required,
        upstream: required,
        model: required,
      },
      consumes: ['candidates'],
    },
    response: {
      needs: {
        'http.head': required,
        response: required,
      },
    },
    shortCircuit: {
      'http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const { candidates, ...rest } = req;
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
          req: {
            ...rest,
            candidate,
            upstream: candidate.upstream,
            model: candidate.model,
          },
        }),
      );
    },
  });
}
