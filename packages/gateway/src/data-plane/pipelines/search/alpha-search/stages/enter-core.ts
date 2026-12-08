import {
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
} from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const enterAlphaSearchCoreStage = gatewayHttpSpaces.alphaSearch.stage.branch({
  name: 'gateway:alpha-search:enter-core',
  request: {
    'http.headers': required,
    payload: required,
  },
  to: {
    core: {
      space: gatewayCoreSpaces.alphaSearch,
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
