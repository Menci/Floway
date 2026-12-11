import type { GatewayServices } from '../../../../common/index.ts';
import {
  affinityCodecFor,
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../../common/index.ts';
import { applyOpenAIResponsesAffinityToCompaction } from '../../lib/affinity.ts';
import {
  defineStep,
  ok,
  optional,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  UpstreamModel,
  ProtocolOperationError,
  ProtocolResponse,
  UpstreamSnapshot,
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
    needs: {
      response: required<Result<ProtocolResponse<'openaiResponsesCompact'>, ProtocolOperationError<'openaiResponsesCompact'>>>(),
    },
    provides: {
      response: required<Result<ProtocolResponse<'openaiResponsesCompact'>, ProtocolOperationError<'openaiResponsesCompact'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const options: AffinityEgressOptions = {
      codec: affinityCodecFor(scope.services),
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    return {
      ...res,
      response: ok(await applyOpenAIResponsesAffinityToCompaction(res.response.value, options)),
    };
  },
});
