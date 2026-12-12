import {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../lib/stream-compatibility.ts';
import {
  defineStep,
  getHeader,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  operationOk,
  PROTOCOL_OPS,
  type ProtocolOperationResult,
  type ProtocolResponse,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const createSerializeStreamItemsStage = <
  Op extends 'anthropicMessages' | 'openaiResponses',
>(op: Op) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:serialize-stream-items`,
    request: {
      needs: {
        'inbound.http.headers': required<HttpHeaders>(),
        model: required<UpstreamModel>(),
      },
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<Op>>(),
      },
      provides: {
        response: required<ProtocolOperationResult<Op>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;
      const userAgent = getHeader(req['inbound.http.headers'], 'user-agent') ?? null;
      if (!shouldSerializeStreamItems(req.model.options.streamItemSerialization, op, userAgent)) {
        return res;
      }
      const { head, body } = res.response.value;
      const serialized = (
        op === 'anthropicMessages'
          ? serializeAnthropicMessagesStream(scope, body as ProtocolResponse<'anthropicMessages'>)
          : serializeOpenAIResponsesStream(scope, body as ProtocolResponse<'openaiResponses'>)
      ) as ProtocolResponse<Op>;
      return {
        ...res,
        response: operationOk(head, serialized),
      };
    },
  });
