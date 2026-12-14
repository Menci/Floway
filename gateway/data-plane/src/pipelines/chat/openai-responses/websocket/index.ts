import {
  gatewayWebSocketSpace,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
} from '../../../common/index.ts';
import { openaiResponsesWebSocketSessionStage } from './stages/session.ts';
import { compose } from '@floway-dev/pipeline';

export const openaiResponsesWebSocketPipeline = compose({
  name: 'gateway:openai-responses-websocket',
  spaces: [gatewayWebSocketSpace],
  request: INBOUND_WS_REQUEST,
  response: INBOUND_WS_RESPONSE,
  stages: [openaiResponsesWebSocketSessionStage],
});
