import {
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
} from '../../../../common/space.ts';
import { openaiResponsesWebSocketEdgeSpace } from '../space.ts';
import { required } from '@floway-dev/pipeline';

export const enterWebSocketCoreStage = openaiResponsesWebSocketEdgeSpace.stage.branch({
  name: 'gateway:openai-responses-websocket:enter-core',
  request: {
    'http.headers': required,
    modelId: required,
    payload: required,
  },
  to: {
    core: {
      space: gatewayCoreSpaces.openaiResponses,
      request: {
        consumes: ['http.headers'],
        provides: {
          'inbound.headers': required,
        },
      },
      response: {
        needs: GATEWAY_CORE_RESPONSE,
      },
    },
  },
  execute: async (req, scope) => {
    const { 'http.headers': inboundHeaders, ...rest } = req;
    return await scope.to.core({
      ...rest,
      'inbound.headers': inboundHeaders,
    });
  },
});
