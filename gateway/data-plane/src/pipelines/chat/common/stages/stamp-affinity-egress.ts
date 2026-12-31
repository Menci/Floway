import type { GatewayServices } from '../../../common/space.ts';
import { affinityIdentity, type AffinityEgressOptions } from '../lib/affinity.ts';
import { affinityCodecFor } from '../lib/codecs.ts';
import type { ChatTargetApi } from '../target.ts';
import type { GatewayModelCandidate } from '@floway-dev/gateway-catalog';
import { defineStep, required, service, type StageScope } from '@floway-dev/pipeline';
import {
  operationOk,
  PROTOCOL_OPS,
  type ProtocolOperationResult,
  type ProtocolResponse,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

type Wrap<Op extends ChatTargetApi> = (
  scope: StageScope<GatewayServices>,
  body: ProtocolResponse<Op>,
  options: AffinityEgressOptions,
) => ProtocolResponse<Op>;

export const createStampAffinityEgressStage = <Op extends ChatTargetApi>(
  op: Op,
  select: (services: GatewayServices) => Wrap<Op> | undefined,
) => defineStep({
  name: `gateway:${PROTOCOL_OPS[op].slug}:stamp-affinity-egress`,
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<Op>>() },
    provides: { response: required<ProtocolOperationResult<Op>>() },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const wrap = select(scope.services);
    if (!wrap) return res;
    const { head, body } = res.response.value;
    const output = wrap(scope, body, {
      codec: affinityCodecFor(scope.services.auth),
      affinity: affinityIdentity(req.upstream, req.model, req.candidate.rules),
    });
    return { ...res, response: operationOk(head, output) };
  },
});
