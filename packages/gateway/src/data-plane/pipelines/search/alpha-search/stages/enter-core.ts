import {
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
} from '../../../common/index.ts';
import { ALPHA_SEARCH_CORE_REQUEST } from '../lib/schema.ts';
import { required } from '@floway-dev/pipeline';

export const enterAlphaSearchCoreStage = gatewayHttpSpaces.alphaSearch.stage.branch({
  name: 'gateway:alpha-search:enter-core',
  request: ALPHA_SEARCH_CORE_REQUEST,
  to: {
    core: {
      space: gatewayCoreSpaces.alphaSearch,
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
