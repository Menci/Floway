import type {
  AttemptTarget,
  GatewayChatCoreOp,
  GatewayCoreBaseRequest,
  GatewayCoreResponse,
  GatewayServices,
} from '../../../common/space.ts';
import {
  selectAffinityCandidates,
  type AffinityRequestAnalysis,
} from '../lib/affinity.ts';
import { defineSpace, required, type Scope, type Step } from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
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

interface ResolveAffinityStepRequest<Op extends GatewayChatCoreOp> {
  candidates: GatewayCoreBaseRequest['candidates'];
  payload: UpstreamOpMap[Op]['request']['payload'];
  attemptTargets: readonly AttemptTarget<UpstreamOpMap[Op]['request']['payload']>[];
}

// Resolves client-carried affinity once per request and projects each viable
// candidate into an immutable AttemptTarget so failover never re-runs HMAC/AEAD
// verification or AST walks per attempt.
export const createResolveAffinityStage = <Op extends GatewayChatCoreOp>(
  op: Op,
  options: ResolveAffinityStageOptions<Op>,
): Step<ResolveAffinityStepRequest<Op>, GatewayCoreResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    ResolveAffinityStepRequest<Op>,
    GatewayCoreResponse<Op>,
    GatewayServices
  >();
  const stageName = options.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:resolve-affinity`;

  return space.stage.step({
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
