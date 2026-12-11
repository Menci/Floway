import { shouldSerializeStreamItems } from '../lib/stream-compatibility.ts';
import {
  carryResources,
  defineStep,
  getHeader,
  ok,
  required,
  type HttpHeaders,
  type Result,
  type StageScope,
} from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  type ProtocolOperationError,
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
        response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
      },
      provides: {
        response: required<Result<ProtocolResponse<Op>, ProtocolOperationError<Op>>>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;
      const userAgent = getHeader(req['inbound.http.headers'], 'user-agent') ?? null;
      if (!shouldSerializeStreamItems(req.model.enabledFlags, op, userAgent)) {
        return res;
      }
      const serialized = serialize(scope, res.response.value, true);
      return {
        ...res,
        response: carryResources(ok(serialized), serialized),
      };
    },
  });
