import {
  gatewayChatCoreSpace,
  type AttemptTarget,
  type GatewayChatCoreOp,
  type GatewayChatCoreRequest,
  type GatewayCoreResponse,
  type GatewayServices,
} from '../../../common/space.ts';
import {
  selectAffinityCandidates,
  type AffinityRequestAnalysis,
} from '../lib/affinity.ts';
import { required, type Scope, type Step } from '@floway-dev/pipeline';
import {
  UPSTREAM_OPS,
  type OperationErrorResponse,
  type UpstreamOpMap,
  type UpstreamProtocolError,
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
): Step<GatewayChatCoreRequest<Op>, GatewayCoreResponse<Op>, GatewayServices> => {
  const stageName = options.name ?? `gateway:${UPSTREAM_OPS[op].slug}:resolve-affinity`;

  return gatewayChatCoreSpace(op).stage.step({
    name: stageName,
    request: {
      needs: {
        candidates: required,
        payload: required,
      },
      provides: {
        attemptTargets: required,
      },
      consumes: ['candidates'],
    },
    shortCircuit: {
      'outbound.http.head': required,
      response: required,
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
