import { gatewayCoreSpaces } from '../../../common/space.ts';
import {
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/lib/affinity.ts';
import { wrapOpenAIResponsesAffinityStream } from '../lib/affinity.ts';
import { optional, required } from '@floway-dev/pipeline';
import { upstreamOk } from '@floway-dev/upstream';

export const openaiResponsesAffinityEgressStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:apply-affinity-egress',
  request: {
    needs: {
      upstream: required,
      model: required,
      aliasRules: optional,
    },
  },
  response: {
    needs: {
      response: required,
    },
    provides: {
      response: required,
    },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    const { head, value, usageModelKey } = res.response.value;
    const options: AffinityEgressOptions = {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    return {
      ...res,
      response: upstreamOk(head, wrapOpenAIResponsesAffinityStream(scope, value, options), usageModelKey),
    };
  },
});
