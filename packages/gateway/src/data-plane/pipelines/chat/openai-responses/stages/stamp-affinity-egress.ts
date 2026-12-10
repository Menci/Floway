import type { GatewayServices } from '../../../common/index.ts';
import {
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/index.ts';
import { wrapOpenAIResponsesAffinityEgress } from '../lib/affinity.ts';
import {
  carryResources,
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
    needs: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
    provides: {
      response: required<Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>>(),
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const options: AffinityEgressOptions = {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    const wrappedStream = wrapOpenAIResponsesAffinityEgress(scope, res.response.value, options);
    return {
      ...res,
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
