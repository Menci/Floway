import type { GatewayServices } from '../../../common/index.ts';
import { defineSpace, type HttpHeaders, type Result } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  ProtocolError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface OpenAIResponsesWebSocketDelivery {
  readonly createdAt: number;
}

export interface OpenAIResponsesWebSocketEdgeRequest {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: CanonicalOpenAIResponsesPayload;
  delivery: OpenAIResponsesWebSocketDelivery;
  'ws.responseId': string;
  'ws.sessionId': string;
}

export interface OpenAIResponsesWebSocketEdgeResponse {
  'http.head': HttpResponseHead | null;
  response: Result<UpstreamProtocolResponse<'openaiResponses'>, ProtocolError>;
}

export const openaiResponsesWebSocketEdgeSpace = defineSpace<
  OpenAIResponsesWebSocketEdgeRequest,
  OpenAIResponsesWebSocketEdgeResponse,
  GatewayServices
>();
