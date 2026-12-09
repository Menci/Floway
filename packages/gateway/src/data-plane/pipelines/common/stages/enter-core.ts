import {
  GATEWAY_CORE_RESPONSE,
  type GatewayCoreModelRoutedBaseRequest,
  type GatewayCoreOpResponse,
  type GatewayHttpEdgeResponse,
  type GatewayHttpModelRoutedBaseRequest,
  type GatewayServices,
  type ModelRoutedUpstreamOp,
} from '../space.ts';
import { defineSpace, required } from '@floway-dev/pipeline';
import { UPSTREAM_OP_SLUG } from '@floway-dev/upstream';

export interface EnterCoreStageOptions {
  readonly name?: string;
}

export const createEnterCoreStage = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
  options?: EnterCoreStageOptions,
) => {
  const httpSpace = defineSpace<
    GatewayHttpModelRoutedBaseRequest<Op>,
    GatewayHttpEdgeResponse<Op>,
    GatewayServices
  >();
  const coreSpace = defineSpace<
    GatewayCoreModelRoutedBaseRequest<Op>,
    GatewayCoreOpResponse<Op>,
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
