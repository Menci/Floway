import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import type {
  AttemptTarget,
  GatewayChatCoreOp,
  GatewayServices,
} from '../../../common/space.ts';
import {
  selectAffinityCandidates,
  type AffinityRequestAnalysis,
} from '../lib/affinity.ts';
import {
  defineStep,
  required,
  service,
  type Result,
  type Scope,
} from '@floway-dev/pipeline';
import {
  UPSTREAM_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationErrorResponse,
  type UpstreamOperationError,
  type UpstreamOpMap,
  type UpstreamProtocolError,
  type UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export type AffinityResolveScope = Pick<Scope, 'signal'> & { readonly services: GatewayServices };

export interface ResolveAffinityStageOptions<Op extends GatewayChatCoreOp> {
  readonly name?: string;
  readonly analyze: (
    payload: UpstreamOpMap[Op]['request']['payload'],
    scope: AffinityResolveScope,
  ) =>
    | Promise<AffinityRequestAnalysis<UpstreamOpMap[Op]['request']['payload']>>
    | AffinityRequestAnalysis<UpstreamOpMap[Op]['request']['payload']>;
  readonly routingUnavailableError: (message: string) => OperationErrorResponse<UpstreamProtocolError<Op>>;
}

// Resolves client-carried affinity once per request and projects each viable
// candidate into an immutable AttemptTarget so failover reuses precomputed
// HMAC/AEAD verification and AST results across attempts.
export const createResolveAffinityStage = <Op extends GatewayChatCoreOp>(
  op: Op,
  options: ResolveAffinityStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${UPSTREAM_OPS[op].slug}:resolve-affinity`;

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
      },
      provides: {
        attemptTargets: required<readonly AttemptTarget<UpstreamOpMap[Op]['request']['payload']>[]>(),
      },
      consumes: ['candidates'],
    },
    shortCircuit: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<UpstreamProtocolResponse<Op>, UpstreamOperationError<Op>>>(),
    },
    execute: async (req, scope) => {
      const analysis = await options.analyze(req.payload, scope);
      const selection = selectAffinityCandidates(req.candidates, analysis);
      if ('kind' in selection) {
        scope.services.dump?.error('gateway');
        return options.routingUnavailableError(selection.message);
      }
      const attemptTargets: AttemptTarget<UpstreamOpMap[Op]['request']['payload']>[] = selection.candidates.map(candidate => ({
        candidate,
        payload: selection.payloadFor(candidate),
      }));
      const { candidates: _candidates, ...rest } = req;
      return await scope.next({
        ...rest,
        attemptTargets,
      });
    },
  });
};
