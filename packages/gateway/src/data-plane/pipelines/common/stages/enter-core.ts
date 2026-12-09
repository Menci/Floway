import {
  GATEWAY_CORE_RESPONSE,
  type GatewayCoreResponse,
  type GatewayHttpResponse,
  type GatewayServices,
  type InboundHttpRequest,
  type ModelRoutedUpstreamOp,
} from '../space.ts';
import { defineSpace, required } from '@floway-dev/pipeline';
import { UPSTREAM_OP_SLUG, type UpstreamOpMap } from '@floway-dev/upstream';

export interface EnterCoreStageOptions {
  readonly name?: string;
}

type EnterCoreRequest<Op extends ModelRoutedUpstreamOp> =
  Pick<InboundHttpRequest, 'inbound.http.headers'>
  & { modelId: string; payload: UpstreamOpMap[Op]['request']['payload'] };

export const createEnterCoreStage = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
  options?: EnterCoreStageOptions,
) => {
  const httpSpace = defineSpace<
    EnterCoreRequest<Op>,
    GatewayHttpResponse<Op>,
    GatewayServices
  >();
  const coreSpace = defineSpace<
    EnterCoreRequest<Op>,
    GatewayCoreResponse<Op>,
    GatewayServices
  >();
  return httpSpace.stage.branch({
    name: options?.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:enter-core`,
    request: {
      'inbound.http.headers': required,
      modelId: required,
      payload: required,
    },
    to: {
      core: {
        space: coreSpace,
        response: {
          needs: GATEWAY_CORE_RESPONSE,
        },
      },
    },
    execute: async (req, scope) => await scope.to.core(req),
  });
};
