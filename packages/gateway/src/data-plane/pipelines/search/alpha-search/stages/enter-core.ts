import {
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
  gatewayHttpSpaces,
} from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const enterAlphaSearchCoreStage = gatewayHttpSpaces.alphaSearch.stage.branch({
  name: 'gateway:alpha-search:enter-core',
  request: {
    'inbound.http.headers': required,
    payload: required,
  },
  to: {
    core: {
      space: gatewayCoreSpaces.alphaSearch,
      response: {
        needs: GATEWAY_CORE_RESPONSE,
      },
    },
  },
  execute: async (req, scope) => await scope.to.core(req),
});
