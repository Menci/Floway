import type {
  AttemptTarget,
  GatewayChatCoreOp,
  GatewayChatCoreOpBaseRequest,
  GatewayCoreOpResponse,
  GatewayServices,
} from '../../../common/space.ts';
import {
  selectAffinityCandidates,
  type AffinityRequestAnalysis,
} from '../lib/affinity.ts';
import { defineSpace, err, required, type Scope, type Step } from '@floway-dev/pipeline';
import {
  UPSTREAM_OP_SLUG,
  type UpstreamError,
  type UpstreamRequestPayload,
} from '@floway-dev/upstream';

export type AffinityResolveScope = Pick<Scope, 'signal'> & { readonly services: GatewayServices };

export interface ResolveAffinityStageOptions<Op extends GatewayChatCoreOp> {
  readonly name?: string;
  readonly analyze: (
    payload: UpstreamRequestPayload<Op>,
    scope: AffinityResolveScope,
  ) => Promise<AffinityRequestAnalysis<UpstreamRequestPayload<Op>>> | AffinityRequestAnalysis<UpstreamRequestPayload<Op>>;
  readonly routingUnavailableError: (message: string) => UpstreamError;
}

// Resolves client-carried affinity once per request and projects each viable
// candidate into an immutable AttemptTarget so failover never re-runs HMAC/AEAD
// verification or AST walks per attempt.
export const createResolveAffinityStage = <Op extends GatewayChatCoreOp>(
  op: Op,
  options: ResolveAffinityStageOptions<Op>,
): Step<GatewayChatCoreOpBaseRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = defineSpace<
    GatewayChatCoreOpBaseRequest<Op>,
    GatewayCoreOpResponse<Op>,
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
      response: required,
    },
    execute: async (req, scope) => {
      const analysis = await options.analyze(req.payload, scope);
      const selection = selectAffinityCandidates(req.candidates, analysis);
      if ('kind' in selection) {
        scope.services.dump?.error('gateway');
        return {
          response: err(options.routingUnavailableError(selection.message)),
        };
      }
      const attemptTargets: AttemptTarget<UpstreamRequestPayload<Op>>[] = selection.candidates.map(candidate => ({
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
