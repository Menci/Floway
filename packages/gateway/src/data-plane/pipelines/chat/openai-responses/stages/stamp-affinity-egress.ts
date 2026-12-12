import type { GatewayModelCandidate } from '../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import { wrapOpenAIResponsesAffinityEgress } from '../lib/affinity.ts';
import {
  defineStep,
  required,
  service,
} from '@floway-dev/pipeline';
import {
  operationOk,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const stampOpenAIResponsesAffinityEgressStage = defineStep({
  name: 'gateway:openai-responses:stamp-affinity-egress',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const options: AffinityEgressOptions = {
      codec: affinityCodecFor(scope.services),
      affinity: affinityIdentity(req.upstream, req.model, req.candidate.rules),
    };
    const { head, body } = res.response.value;
    const wrappedStream = wrapOpenAIResponsesAffinityEgress(scope, body, options);
    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
