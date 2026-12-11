import {
  gatewayCoreResponseSlots,
  type GatewayServices,
} from '../../../common/index.ts';
import {
  defineBranch,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';

export const routeAlphaSearchStage = defineBranch({
  name: 'gateway:alpha-search:route-search',
  services: service<GatewayServices>(),
  request: {
    'inbound.http.headers': required<HttpHeaders>(),
    payload: required<OpenAIAlphaSearchPayload>(),
  },
  to: {
    passthrough: {
      response: { needs: gatewayCoreResponseSlots<'alphaSearch'>() },
    },
    local: {
      request: { consumes: ['inbound.http.headers'] },
      response: { needs: gatewayCoreResponseSlots<'alphaSearch'>() },
    },
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    if (webSearchConfig.passthroughOpenAiSearch.enabled) {
      return await scope.to.passthrough(req);
    }
    const { 'inbound.http.headers': _headers, ...localReq } = req;
    return await scope.to.local(localReq);
  },
});
