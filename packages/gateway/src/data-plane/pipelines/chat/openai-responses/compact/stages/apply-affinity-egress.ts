import type { GatewayServices } from '../../../../common/space.ts';
import {
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../../common/lib/affinity.ts';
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
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const openaiResponsesCompactAffinityEgressStage = defineStep({
  name: 'gateway:openai-responses-compact:apply-affinity-egress',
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
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponsesCompact'>, UpstreamOperationError<'openaiResponsesCompact'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const options: AffinityEgressOptions = {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    return {
      ...res,
      response: ok(await applyOpenAIResponsesAffinityToCompaction(res.response.value, options)),
    };
  },
});
