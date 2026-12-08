import {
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
    request: {
      'http.headers': required,
      modelId: required,
      payload: required,
    },
    to: {
      core: {
        space: coreSpace,
        request: {
          consumes: ['http.headers'],
          provides: {
            'inbound.headers': required,
          },
        },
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
      const { 'http.headers': inboundHeaders, ...reqRest } = req;
      const res = await scope.to.core({
        ...reqRest,
        'inbound.headers': inboundHeaders,
      });
      const { 'http.head': upstreamHead, ...resRest } = res;
      return {
        ...resRest,
        'upstream.head': upstreamHead,
      };
    },
  });
};
