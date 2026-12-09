import {
  GATEWAY_CORE_RESPONSE,
  gatewayModelRoutedCoreSpace,
  gatewayModelRoutedHttpSpace,
  type ModelRoutedUpstreamOp,
} from '../space.ts';
import { required } from '@floway-dev/pipeline';
import { UPSTREAM_OPS } from '@floway-dev/upstream';

export interface EnterCoreStageOptions {
  readonly name?: string;
}

export const createEnterCoreStage = <Op extends ModelRoutedUpstreamOp>(
  op: Op,
  options?: EnterCoreStageOptions,
) =>
  gatewayModelRoutedHttpSpace(op).stage.branch({
    name: options?.name ?? `gateway:${UPSTREAM_OPS[op].slug}:enter-core`,
    request: {
      'inbound.http.headers': required,
      modelId: required,
      payload: required,
    },
    to: {
      core: {
        space: gatewayModelRoutedCoreSpace(op),
        response: {
          needs: GATEWAY_CORE_RESPONSE,
        },
      },
    },
    execute: async (req, scope) => await scope.to.core(req),
  });
