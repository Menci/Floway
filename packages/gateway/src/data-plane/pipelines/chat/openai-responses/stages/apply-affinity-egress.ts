import { gatewayCoreSpaces } from '../../../common/space.ts';
import {
  affinityIdentityForCandidate,
  type AffinityEgressOptions,
} from '../../common/affinity.ts';
import { wrapOpenAIResponsesAffinityStream } from '../lib/affinity.ts';
import { ok, required } from '@floway-dev/pipeline';

export const openaiResponsesAffinityEgressStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:apply-affinity-egress',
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
      response: ok(wrapOpenAIResponsesAffinityStream(scope, res.response.value, options)),
    };
  },
});
