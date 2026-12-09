import {
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
} from '../../../../common/space.ts';
import { openaiResponsesWebSocketEdgeSpace } from '../space.ts';
import { required } from '@floway-dev/pipeline';

export const enterWebSocketCoreStage = openaiResponsesWebSocketEdgeSpace.stage.branch({
  name: 'gateway:openai-responses-websocket:enter-core',
  request: {
    'inbound.http.headers': required,
    modelId: required,
    payload: required,
  },
  to: {
    core: {
      space: gatewayCoreSpaces.openaiResponses,
      response: {
        needs: GATEWAY_CORE_RESPONSE,
      },
    },
  },
  execute: async (req, scope) => await scope.to.core(req),
});
