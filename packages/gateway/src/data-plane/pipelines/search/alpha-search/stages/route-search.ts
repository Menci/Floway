import type { GatewayServices } from '../../../common/index.ts';
import {
  defineBranch,
  optional,
  required,
  service,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { OpenAIAlphaSearchPayload } from '@floway-dev/protocols/openai-alpha-search';
import type { ProtocolOperationResult } from '@floway-dev/upstream';

export const routeAlphaSearchStage = defineBranch({
  name: 'gateway:alpha-search:route-search',
  services: service<GatewayServices>(),
  request: {
    'inbound.http.headers': required<HttpHeaders>(),
    payload: required<OpenAIAlphaSearchPayload>(),
  },
  to: {
    passthrough: {
      response: {
        needs: {
          response: required<ProtocolOperationResult<'alphaSearch'>>(),
          'outbound.http.dialStartedAt': optional<number>(),
        },
        consumes: ['outbound.http.dialStartedAt'],
      },
    },
    local: {
      request: { consumes: ['inbound.http.headers'] },
      response: {
        needs: {
          response: required<ProtocolOperationResult<'alphaSearch'>>(),
        },
      },
    },
  },
  execute: async (req, scope) => {
    const webSearchConfig = await scope.services.localWebSearch.loadConfig();
    if (webSearchConfig.passthroughOpenAiSearch.enabled) {
      const { 'outbound.http.dialStartedAt': _dialStartedAt, ...res } = await scope.to.passthrough(req);
      return res;
    }
    const { 'inbound.http.headers': _headers, ...localReq } = req;
    return await scope.to.local(localReq);
  },
});
