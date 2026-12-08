import { gatewayCoreSpaces } from '../../../../common/space.ts';
import {
  affinityIdentityForCandidate,
  type AffinityEgressOptions,
} from '../../../common/affinity.ts';
import { applyOpenAIResponsesAffinityToCompaction } from '../../lib/affinity.ts';
import { ok, required } from '@floway-dev/pipeline';

export const openaiResponsesCompactAffinityEgressStage = gatewayCoreSpaces.openaiResponsesCompact.stage.step({
  name: 'gateway:openai-responses-compact:apply-affinity-egress',
  request: {
    needs: {
      candidate: required,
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
      affinity: affinityIdentityForCandidate(req.candidate),
    };
    return {
      ...res,
      response: ok(await applyOpenAIResponsesAffinityToCompaction(res.response.value, options)),
    };
  },
});
