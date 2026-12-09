import { gatewayCoreSpaces } from '../../../../common/space.ts';
import {
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../../common/lib/affinity.ts';
import { applyOpenAIResponsesAffinityToCompaction } from '../../lib/affinity.ts';
import { ok, optional, required } from '@floway-dev/pipeline';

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
