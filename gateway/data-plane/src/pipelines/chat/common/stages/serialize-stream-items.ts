import type { GatewayServices } from '../../../common/index.ts';
import {
  serializeAnthropicMessagesStream,
  serializeOpenAIResponsesStream,
  shouldSerializeStreamItems,
} from '../lib/stream-compatibility.ts';
import {
  defineStep,
  getHeader,
  required,
  service,
  type HttpHeaders,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  operationOk,
  PROTOCOL_OPS,
  type ProtocolOperationResult,
  type ProtocolResponse,
} from '@floway-dev/upstream';

const finishSerializeStreamItems = async <
  Op extends 'anthropicMessages' | 'openaiResponses',
  TRes extends { readonly response: ProtocolOperationResult<Op> },
>(
  call: Promise<TRes>,
  scope: StageScope<GatewayServices>,
  op: Op,
): Promise<TRes> => {
  const res = await call;
  if (!res.response.ok) return res;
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
};

export const createSerializeStreamItemsStage = <
  Op extends 'anthropicMessages' | 'openaiResponses',
>(op: Op) =>
  defineStep({
    name: `gateway:${PROTOCOL_OPS[op].slug}:serialize-stream-items`,
    services: service<GatewayServices>(),
    request: {
      needs: {
        'inbound.http.headers': required<HttpHeaders>(),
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
    // Synchronous trampoline drops `req` from the stack before any await so
    // request payloads stay eligible for GC during upstream TTFB and streaming.
    execute: (req, scope) => {
      const userAgent = getHeader(req['inbound.http.headers'], 'user-agent') ?? null;
      const mode = scope.services.auth.clientSettings.streamItemSerialization.value;
      const call = scope.next(req);
      if (!shouldSerializeStreamItems(mode, op, userAgent)) {
        return call;
      }
      return finishSerializeStreamItems(call, scope, op);
    },
  });
