import {
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpace,
  gatewayHttpSpace,
} from '../space.ts';
import { required } from '@floway-dev/pipeline';
import { UPSTREAM_OP_SLUG, type UpstreamOp } from '@floway-dev/upstream';

export interface EnterCoreStageOptions {
  readonly name?: string;
}

export const createEnterCoreStage = <Op extends UpstreamOp>(
  op: Op,
  options?: EnterCoreStageOptions,
) => {
  const httpSpace = gatewayHttpSpace(op);
  const coreSpace = gatewayCoreSpace(op);
  return httpSpace.stage.branch({
    name: options?.name ?? `gateway:${UPSTREAM_OP_SLUG[op]}:enter-core`,
    request: GATEWAY_CORE_REQUEST,
    to: {
      core: {
        space: coreSpace,
        response: {
          needs: GATEWAY_CORE_RESPONSE,
          consumes: ['http.head'],
          provides: {
            'upstream.head': required,
          },
        },
      },
    },
    execute: async (req, scope) => {
      const res = await scope.to.core(req);
      const { 'http.head': upstreamHead, ...rest } = res;
      return {
        ...rest,
        'upstream.head': upstreamHead,
      };
    },
  });
};
