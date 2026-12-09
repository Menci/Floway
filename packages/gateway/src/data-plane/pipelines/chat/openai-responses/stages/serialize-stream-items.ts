import {
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../../common/lib/stream-compatibility.ts';
import {
  carryResources,
  defineStep,
  getHeader,
  ok,
  required,
  type HttpHeaders,
  type Result,
} from '@floway-dev/pipeline';
import type {
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export const serializeStreamItemsStage = defineStep({
  name: 'gateway:openai-responses:serialize-stream-items',
  request: {
    needs: {
      'inbound.http.headers': required<HttpHeaders>(),
      model: required<UpstreamModel>(),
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
    const userAgent = getHeader(req['inbound.http.headers'], 'user-agent') ?? null;
    const enabled = shouldSerializeStreamItems(req.model.enabledFlags, 'openaiResponses', userAgent);
    if (!enabled) return res;
    const serializedStream = serializeOpenAIResponsesStream(scope, res.response.value, true);
    return {
      ...res,
      response: carryResources(ok(serializedStream), serializedStream),
    };
  },
});
