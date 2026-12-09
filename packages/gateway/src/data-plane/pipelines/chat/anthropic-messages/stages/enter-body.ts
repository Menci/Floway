import { gatewayCoreSpaces } from '../../../common/index.ts';
import {
  CHAT_ANTHROPIC_BODY_REQUEST,
  CHAT_BODY_RESPONSE,
} from '../../common/index.ts';

export const enterAnthropicMessagesBodyStage = gatewayCoreSpaces.anthropicMessages.stage.branch({
  name: 'gateway:anthropic-messages:enter-body',
  request: CHAT_ANTHROPIC_BODY_REQUEST,
  to: { body: { response: { needs: CHAT_BODY_RESPONSE } } },
  execute: async (req, scope) => await scope.to.body(req),
});
