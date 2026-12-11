import type { GatewayModelCandidate } from '../../../../../upstreams/resolution.ts';
import type { GatewayServices } from '../../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../../common/index.ts';
import { applyOpenAIResponsesAffinityToCompaction } from '../../lib/affinity.ts';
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

export const stampOpenAIResponsesCompactAffinityEgressStage = defineStep({
  name: 'gateway:openai-responses-compact:stamp-affinity-egress',
  services: service<GatewayServices>(),
  request: {
    needs: {
      candidate: required<GatewayModelCandidate>(),
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponsesCompact'>>() },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const options: AffinityEgressOptions = {
      codec: affinityCodecFor(scope.services),
      affinity: affinityIdentity(req.upstream, req.model, req.candidate.rules),
    };
    const { head, body } = res.response.value;
    return {
      ...res,
      response: operationOk(head, await applyOpenAIResponsesAffinityToCompaction(body, options)),
    };
  },
});
