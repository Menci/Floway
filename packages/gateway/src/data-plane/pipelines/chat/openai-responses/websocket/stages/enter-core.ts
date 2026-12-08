import {
  GATEWAY_CORE_REQUEST,
  GATEWAY_CORE_RESPONSE,
  gatewayCoreSpaces,
} from '../../../../common/space.ts';
import { openaiResponsesWebSocketEdgeSpace } from '../space.ts';

export const enterWebSocketCoreStage = openaiResponsesWebSocketEdgeSpace.stage.branch({
  name: 'gateway:openai-responses-websocket:enter-core',
  request: GATEWAY_CORE_REQUEST,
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
