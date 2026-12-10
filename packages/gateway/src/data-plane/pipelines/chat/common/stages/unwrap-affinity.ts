import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../common/space.ts';
import {
  selectAffinityCandidates,
  type AffinityUnwrapResult,
} from '../lib/affinity.ts';
import {
  defineStep,
  required,
  service,
  type Result,
  type Scope,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type HttpResponseHead,
  type HttpTransportFailure,
  type OperationErrorResponse,
  type ProtocolOp,
  type ProtocolOperationError,
  type ProtocolOpMap,
  type ProtocolError,
  type ProtocolResponse,
} from '@floway-dev/upstream';

export type AffinityUnwrapScope = Pick<Scope, 'signal'> & { readonly services: GatewayServices };

export interface UnwrapAffinityStageOptions<Op extends ProtocolOp> {
  readonly name?: string;
  readonly unwrap: (
    payload: ProtocolOpMap[Op]['request']['payload'],
    scope: AffinityUnwrapScope,
  ) =>
    | Promise<AffinityUnwrapResult<ProtocolOpMap[Op]['request']['payload']>>
    | AffinityUnwrapResult<ProtocolOpMap[Op]['request']['payload']>;
  readonly routingUnavailableError: (message: string) => OperationErrorResponse<ProtocolError<Op>>;
}

// Decodes client-carried opaque affinity blobs once per request, attaches
// `[OPAQUE_BLOB_AFFINITY]` metadata directly onto Floway-owned carrier objects
// in `payload`, and narrows/reorders `candidates` by compatibility preference
// while leaving per-attempt payload projection to `project-affinity-ingress`.
export const createUnwrapAffinityStage = <Op extends ProtocolOp>(
  op: Op,
  options: UnwrapAffinityStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${PROTOCOL_OPS[op].slug}:unwrap-affinity`;

  return defineStep({
    name: stageName,
    services: service<GatewayServices>(),
    request: {
      needs: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
      provides: {
        candidates: required<readonly GatewayModelCandidate[]>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
    },
    shortCircuit: {
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
    },
    execute: async (req, scope) => {
      const unwrapped = await options.unwrap(req.payload, scope);
      const candidates = selectAffinityCandidates(req.candidates, unwrapped.analysis);
      if ('kind' in candidates) {
        scope.services.dump?.error('gateway');
        return options.routingUnavailableError(candidates.message);
      }
      return await scope.next({
        ...req,
        candidates,
        payload: unwrapped.payload,
      });
    },
  });
};
