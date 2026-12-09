import { gatewayCoreSpaces } from '../../../common/space.ts';
import {
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../../common/lib/stream-compatibility.ts';
import { getHeader, required } from '@floway-dev/pipeline';
import { upstreamOk } from '@floway-dev/upstream';

export const serializeStreamItemsStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:serialize-stream-items',
  request: {
    needs: {
      'http.headers': required,
      model: required,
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
    const userAgent = getHeader(req['http.headers'], 'user-agent') ?? null;
    const enabled = shouldSerializeStreamItems(req.model.enabledFlags, 'openaiResponses', userAgent);
    if (!enabled) return res;
    const { head, value, usageModelKey } = res.response.value;
    return {
      ...res,
      response: upstreamOk(head, serializeOpenAIResponsesStream(scope, value, true), usageModelKey),
    };
  },
});
