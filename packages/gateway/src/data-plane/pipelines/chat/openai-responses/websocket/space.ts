import {
  GATEWAY_CORE_REQUEST,
  gatewayCoreSpaces,
} from '../../../common/index.ts';
import {
  optional,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export interface OpenAIResponsesWebSocketRequest {
  'inbound.http.headers': HttpHeaders;
  modelId: string;
  payload: CanonicalOpenAIResponsesPayload;
  'inbound.ws.responseId'?: string;
  'inbound.ws.sessionId'?: string;
}

export const OPENAI_RESPONSES_WEBSOCKET_REQUEST = {
  ...GATEWAY_CORE_REQUEST,
  'inbound.ws.responseId': optional,
  'inbound.ws.sessionId': optional,
} as const;

export const openaiResponsesWebSocketSpace = gatewayCoreSpaces.openaiResponses.extend<{
  'inbound.ws.responseId': string;
  'inbound.ws.sessionId': string;
}>();
