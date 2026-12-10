import {
  createOpenAIResponsesWebSocketSessionStage,
  type OpenAIResponsesWebSocketTurnPipeline,
} from './stages/session.ts';
import {
  gatewayWebSocketSpace,
  INBOUND_WS_REQUEST,
  INBOUND_WS_RESPONSE,
  type GatewayWebSocketServices,
  type InboundWebSocketRequest,
  type InboundWebSocketResponse,
} from '../../../common/index.ts';
import {
  compile,
  compose,
  type CompiledPipeline,
} from '@floway-dev/pipeline';

export {
  INTERRUPT_UPSTREAM_ABORT_WARNING_MS,
  KEEP_ALIVE_EVENT_TYPE,
} from './lib/protocol.ts';
export type { OpenAIResponsesWebSocketTurnPipeline } from './stages/session.ts';

export type OpenAIResponsesWebSocketEntry = CompiledPipeline<
  InboundWebSocketRequest,
  InboundWebSocketResponse,
  GatewayWebSocketServices
>;

export const createOpenAIResponsesWebSocketEntry = (
  turnPipeline: OpenAIResponsesWebSocketTurnPipeline,
): OpenAIResponsesWebSocketEntry => compile(compose({
  name: 'gateway:openai-responses-websocket',
  spaces: [gatewayWebSocketSpace],
  request: INBOUND_WS_REQUEST,
  response: INBOUND_WS_RESPONSE,
  stages: [createOpenAIResponsesWebSocketSessionStage(turnPipeline)],
}));
