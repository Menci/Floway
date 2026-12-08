import {
  gatewayChatCoreSpace,
  type AttemptTarget,
  type GatewayChatCoreOp,
  type GatewayChatCoreOpRequest,
  type GatewayCoreOpResponse,
  type GatewayServices,
} from '../../../common/space.ts';
import {
  selectAffinityCandidates,
  type AffinityRequestAnalysis,
} from '../affinity.ts';
import type { ChatTargetApi } from '../target-picker.ts';
import { err, required, type Scope, type Step } from '@floway-dev/pipeline';
import type { ModelEndpoints } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OP_SLUG,
  type ProtocolError,
  type UpstreamRequestPayload,
} from '@floway-dev/upstream';

export type AffinityResolveScope = Pick<Scope, 'signal'> & { readonly services: GatewayServices };

export interface ResolveAffinityStageOptions<Op extends GatewayChatCoreOp> {
  readonly name?: string;
  readonly analyze: (
    payload: UpstreamRequestPayload<Op>,
    scope: AffinityResolveScope,
  ) => Promise<AffinityRequestAnalysis<UpstreamRequestPayload<Op>>> | AffinityRequestAnalysis<UpstreamRequestPayload<Op>>;
  readonly pickTargetApi?: (endpoints: ModelEndpoints) => ChatTargetApi;
  readonly routingUnavailableError: (message: string) => ProtocolError;
}

// Resolves client-carried affinity once per request and projects each viable
// candidate into an immutable AttemptTarget so failover never re-runs HMAC/AEAD
// verification or AST walks per attempt.
export const createResolveAffinityStage = <Op extends GatewayChatCoreOp>(
  op: Op,
  options: ResolveAffinityStageOptions<Op>,
): Step<GatewayChatCoreOpRequest<Op>, GatewayCoreOpResponse<Op>, GatewayServices> => {
  const space = gatewayChatCoreSpace(op);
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
      'http.head': required,
      response: required,
    },
    execute: async (req, scope) => {
      const analysis = await options.analyze(req.payload, scope);
      const selection = selectAffinityCandidates(req.candidates, analysis);
      if ('kind' in selection) {
        scope.services.dump?.error('gateway');
        return {
          'http.head': null,
          response: err(options.routingUnavailableError(selection.message)),
        };
      }
      const attemptTargets: AttemptTarget<UpstreamRequestPayload<Op>>[] = selection.entries.map(entry => ({
        candidate: entry.candidate,
        payload: selection.payloadFor(entry.candidate),
        ...(options.pickTargetApi !== undefined
          ? { targetApi: options.pickTargetApi(entry.candidate.model.endpoints) }
          : {}),
        ...(entry.candidate.rules !== undefined ? { aliasRules: entry.candidate.rules } : {}),
        affinityMatched: entry.preferred && !entry.degrades,
        degrades: entry.degrades,
      }));
      const { candidates: _candidates, ...rest } = req;
      return await scope.next({
        ...rest,
        attemptTargets,
      });
    },
  });
};
