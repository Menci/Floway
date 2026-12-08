import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
} from '../../common/index.ts';

export const enterOpenAIChatCompletionsBodyStage = gatewayCoreSpaces.openaiChatCompletions.stage.branch({
  name: 'gateway:openai-chat-completions:enter-body',
  request: CHAT_BODY_REQUEST,
  to: { body: { response: { needs: CHAT_BODY_RESPONSE } } },
  execute: async (req, scope) => await scope.to.body(req),
});
