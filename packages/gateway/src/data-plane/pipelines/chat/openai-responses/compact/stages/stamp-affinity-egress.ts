import type { GatewayServices } from '../../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../../common/index.ts';
import { applyOpenAIResponsesAffinityToCompaction } from '../../lib/affinity.ts';
import {
  defineStep,
  optional,
  required,
  service,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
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
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      aliasRules: optional<AliasRules>(),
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
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    const { head, body } = res.response.value;
    return {
      ...res,
      response: operationOk(head, await applyOpenAIResponsesAffinityToCompaction(body, options)),
    };
  },
});
