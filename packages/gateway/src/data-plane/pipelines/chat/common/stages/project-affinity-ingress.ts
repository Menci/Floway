import { targetCompatibilityIdentity } from '../lib/affinity.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/protocols/common';
import {
  PROTOCOL_OPS,
  type UpstreamModel,
  type ProtocolOp,
  type ProtocolOpMap,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ProjectAffinityIngressStageOptions<Op extends ProtocolOp> {
  readonly name?: string;
  readonly project: (
    payload: ProtocolOpMap[Op]['request']['payload'],
    target: OpaqueBlobCompatibilityIdentity,
  ) => ProtocolOpMap[Op]['request']['payload'];
}

// Runs inside each failover attempt right after `run-failover` selects a
// candidate. Reads `[OPAQUE_BLOB_AFFINITY]` annotations stamped by
// `unwrap-affinity` to restore compatible blobs or strip incompatible ones
// immutably without mutating the shared retry input.
export const createProjectAffinityIngressStage = <Op extends ProtocolOp>(
  op: Op,
  options: ProjectAffinityIngressStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${PROTOCOL_OPS[op].slug}:project-affinity-ingress`;

  return defineStep({
    name: stageName,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
      provides: {
        payload: required<ProtocolOpMap[Op]['request']['payload']>(),
      },
    },
    execute: async (req, scope) => {
      const target = targetCompatibilityIdentity(req.upstream, req.model);
      const payload = options.project(req.payload, target);
      if (payload === req.payload) {
        return await scope.next(req);
      }
      return await scope.next({
        ...req,
        payload,
      });
    },
  });
};
