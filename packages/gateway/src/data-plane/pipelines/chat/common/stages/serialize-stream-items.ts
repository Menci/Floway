import { shouldSerializeStreamItems } from '../lib/stream-compatibility.ts';
import {
  defineStep,
  getHeader,
  required,
  type HttpHeaders,
  type StageScope,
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
>(
  op: Op,
  serialize: <S>(
    scope: StageScope<S>,
    source: ProtocolResponse<Op>,
    enabled: boolean,
  ) => ProtocolResponse<Op>,
) =>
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
      if (!shouldSerializeStreamItems(req.model.enabledFlags, op, userAgent)) {
        return res;
      }
      const { head, value } = res.response.value;
      const serialized = serialize(scope, value, true);
      return {
        ...res,
        response: operationOk(head, serialized),
      };
    },
  });
