import { compileWebSocketTurnEntry } from './lib/turn.ts';
import { createOpenAIResponsesWebSocketSessionStage } from './stages/session.ts';
import {
  gatewayWebSocketSpace,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
} from '../../../common/index.ts';
import {
  compileHostedToolSubRequests,
  type HostedToolSubRequestEntries,
} from '../stages/run-hosted-tools/index.ts';
import { compile, compose } from '@floway-dev/pipeline';

export const compileOpenAIResponsesWebSocketEntry = (
  subRequests: HostedToolSubRequestEntries = compileHostedToolSubRequests(),
) => {
  const turnEntry = compileWebSocketTurnEntry(subRequests);
  return compile(compose({
    name: 'gateway:openai-responses-websocket',
    spaces: [gatewayWebSocketSpace],
    request: INBOUND_WS_REQUEST,
    response: INBOUND_WS_RESPONSE,
    stages: [createOpenAIResponsesWebSocketSessionStage(turnEntry)],
  }));
};
