import { gatewayCoreSpaces } from '../../../../common/space.ts';
import {
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../../common/lib/affinity.ts';
import { applyOpenAIResponsesAffinityToCompaction } from '../../lib/affinity.ts';
import { optional, required } from '@floway-dev/pipeline';
import { upstreamOk } from '@floway-dev/upstream';

export const openaiResponsesCompactAffinityEgressStage = gatewayCoreSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:apply-affinity-egress',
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
      response: upstreamOk(head, await applyOpenAIResponsesAffinityToCompaction(value, options), usageModelKey),
    };
  },
});
