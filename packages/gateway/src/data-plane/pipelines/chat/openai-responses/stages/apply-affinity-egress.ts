import { gatewayCoreSpaces } from '../../../common/space.ts';
import {
  affinityIdentity,
  type AffinityEgressOptions,
} from '../../common/lib/affinity.ts';
import { wrapOpenAIResponsesAffinityStream } from '../lib/affinity.ts';
import { carryResources, ok, optional, required } from '@floway-dev/pipeline';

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
    const options: AffinityEgressOptions = {
      codec: scope.services.affinityCodec,
      affinity: affinityIdentity(req.upstream, req.model, req.aliasRules),
    };
    const wrappedStream = wrapOpenAIResponsesAffinityStream(scope, res.response.value, options);
    return {
      ...res,
      response: carryResources(ok(wrappedStream), wrappedStream),
    };
  },
});
