import type { GatewayCoreOutput, GatewayServices } from '../../../common/index.ts';
import {
  defineSpace,
  optional,
  required,
  type HttpHeaders,
  type PickSpec,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export interface OpenAIResponsesWebSocketEdgeRequest {
  'inbound.http.headers': HttpHeaders;
  modelId: string;
  payload: CanonicalOpenAIResponsesPayload;
  'inbound.ws.responseId': string;
  'inbound.ws.sessionId': string;
}

export const OPENAI_RESPONSES_WEBSOCKET_REQUEST = {
  'inbound.http.headers': required,
  modelId: required,
  payload: required,
  'inbound.ws.responseId': optional,
  'inbound.ws.sessionId': optional,
} as const;

export type OpenAIResponsesWebSocketRequest = PickSpec<
  OpenAIResponsesWebSocketEdgeRequest,
  typeof OPENAI_RESPONSES_WEBSOCKET_REQUEST
>;

export const openaiResponsesWebSocketEdgeSpace = defineSpace<
  OpenAIResponsesWebSocketEdgeRequest,
  GatewayCoreOutput<'openaiResponses'>,
  GatewayServices
>();
