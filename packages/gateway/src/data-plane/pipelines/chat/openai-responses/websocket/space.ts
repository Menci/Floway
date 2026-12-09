import type { GatewayServices } from '../../../common/index.ts';
import { defineSpace, type HttpHeaders, type Result } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamOperationError,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface OpenAIResponsesWebSocketEdgeRequest {
  'inbound.http.headers': HttpHeaders;
  modelId: string;
  payload: CanonicalOpenAIResponsesPayload;
  'inbound.ws.responseId': string;
  'inbound.ws.sessionId': string;
}

export interface OpenAIResponsesWebSocketEdgeResponse {
  response: Result<UpstreamProtocolResponse<'openaiResponses'>, UpstreamOperationError<'openaiResponses'>>;
  'outbound.http.head': Result<HttpResponseHead, HttpTransportFailure>;
}

export const openaiResponsesWebSocketEdgeSpace = defineSpace<
  OpenAIResponsesWebSocketEdgeRequest,
  OpenAIResponsesWebSocketEdgeResponse,
  GatewayServices
>();
