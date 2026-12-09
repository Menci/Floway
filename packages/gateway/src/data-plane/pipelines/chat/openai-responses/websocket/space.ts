import type { GatewayServices } from '../../../common/index.ts';
import { defineSpace, type HttpHeaders, type Result } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';
import type {
  UpstreamError,
  UpstreamOk,
  UpstreamProtocolResponse,
} from '@floway-dev/upstream';

export interface OpenAIResponsesWebSocketEdgeRequest {
  'http.headers': HttpHeaders;
  modelId: string;
  payload: CanonicalOpenAIResponsesPayload;
  'ws.responseId': string;
  'ws.sessionId': string;
}

export interface OpenAIResponsesWebSocketEdgeResponse {
  response: Result<UpstreamOk<UpstreamProtocolResponse<'openaiResponses'>>, UpstreamError>;
}

export const openaiResponsesWebSocketEdgeSpace = defineSpace<
  OpenAIResponsesWebSocketEdgeRequest,
  OpenAIResponsesWebSocketEdgeResponse,
  GatewayServices
>();
