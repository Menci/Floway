import { gatewayCoreSpaces } from '../../../common/space.ts';
import { CHAT_BODY_REQUEST, CHAT_BODY_RESPONSE } from '../../common/space.ts';

export const enterOpenAIResponsesBodyStage = gatewayCoreSpaces.openaiResponses.stage.branch({
  name: 'gateway:openai-responses:enter-body',
  request: CHAT_BODY_REQUEST,
  to: {
    body: {
      response: {
        needs: CHAT_BODY_RESPONSE,
      },
    },
  },
  execute: async (req, scope) => await scope.to.body(req),
});
