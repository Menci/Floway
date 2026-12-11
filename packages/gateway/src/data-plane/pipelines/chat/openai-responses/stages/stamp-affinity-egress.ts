import {
  gatewayCoreResponseSlots,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import { wrapOpenAIResponsesAffinityEgress } from '../lib/affinity.ts';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import {
  operationOk,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const stampOpenAIResponsesAffinityEgressStage = defineStep({
  name: 'gateway:openai-responses:stamp-affinity-egress',
  services: service<GatewayServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
    },
  },
  response: {
    needs: gatewayCoreResponseSlots<'openaiResponses'>(),
    provides: gatewayCoreResponseSlots<'openaiResponses'>(),
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const options: AffinityEgressOptions = {
      codec: affinityCodecFor(scope.services),
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    const { head, value } = res.response.value;
    const wrappedStream = wrapOpenAIResponsesAffinityEgress(scope, value, options);
    return {
      ...res,
      response: operationOk(head, wrappedStream),
    };
  },
});
