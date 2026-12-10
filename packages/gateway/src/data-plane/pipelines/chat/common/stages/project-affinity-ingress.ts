import { targetCompatibilityIdentity } from '../lib/affinity.ts';
import {
  defineStep,
  required,
} from '@floway-dev/pipeline';
import type { OpaqueBlobCompatibilityIdentity } from '@floway-dev/protocols/common';
import {
  UPSTREAM_OPS,
  type UpstreamModel,
  type UpstreamOp,
  type UpstreamOpMap,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ProjectAffinityIngressStageOptions<Op extends UpstreamOp> {
  readonly name?: string;
  readonly project: (
    payload: UpstreamOpMap[Op]['request']['payload'],
    target: OpaqueBlobCompatibilityIdentity,
  ) => UpstreamOpMap[Op]['request']['payload'];
}

// Runs inside each failover attempt right after `run-failover` selects a
// candidate. Reads `[OPAQUE_BLOB_AFFINITY]` annotations stamped by
// `unwrap-affinity` to restore compatible blobs or strip incompatible ones
// immutably without mutating the shared retry input.
export const createProjectAffinityIngressStage = <Op extends UpstreamOp>(
  op: Op,
  options: ProjectAffinityIngressStageOptions<Op>,
) => {
  const stageName = options.name ?? `gateway:${UPSTREAM_OPS[op].slug}:project-affinity-ingress`;

  return defineStep({
    name: stageName,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
      },
      provides: {
        payload: required<UpstreamOpMap[Op]['request']['payload']>(),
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
