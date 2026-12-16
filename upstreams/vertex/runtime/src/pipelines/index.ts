import { parseVertexUpstreamSnapshot, type VertexUpstreamConfig } from '../config.ts';
import {
  vertexAnthropicCountTokensUrl,
  vertexAnthropicMessagesUrl,
  vertexDecisionsUrl,
  vertexGeminiUrl,
  vertexOpenAIChatCompletionsUrl,
} from '../endpoints.ts';
import { vertexAuthenticateRequestStage } from './stages/authenticate-request.ts';
import { compose, type HttpHeaders } from '@floway-dev/pipeline';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  requireDecisionTarget,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type ProtocolOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';
import { assertAnthropicPublisher, splitVertexModelId } from '@floway-dev/upstream-vertex-shared';

const JSON_HEADERS: HttpHeaders = [['content-type', 'application/json']];

// The Messages wire version Vertex requires in the body, where the Claude API
// takes a header.
// https://platform.claude.com/docs/en/build-with-claude/claude-models-on-google-cloud/google-managed#making-requests
const VERTEX_ANTHROPIC_VERSION = 'vertex-2023-10-16';

// The OpenAI-compatible endpoint names a model `publisher/model`; a bare id
// is a Gemini model, Google's own publisher.
// https://docs.cloud.google.com/vertex-ai/generative-ai/docs/migrate/openai/auth-and-credentials
const openAIModelField = (upstreamModelId: string): string =>
  splitVertexModelId(upstreamModelId).publisher === undefined ? `google/${upstreamModelId}` : upstreamModelId;

const stripModelField = (payload: object): Record<string, unknown> => {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (key !== 'model') copy[key] = value;
  }
  return copy;
};

const buildVertexHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: VertexUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `vertex:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseVertexUpstreamSnapshot(input.upstream).config),
  });

export const vertexPipelines = {
  openaiChatCompletions: compose({
    name: `vertex:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildVertexHttpRequest('openaiChatCompletions', ({ model, payload }, config) => ({
        method: 'POST',
        url: vertexOpenAIChatCompletionsUrl(config),
        headers: JSON_HEADERS,
        body: {
          kind: 'json',
          value: {
            ...payload,
            stream: true,
            model: openAIModelField(model.upstreamModelId),
          },
        },
      })),
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `vertex:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildVertexHttpRequest('anthropicMessages', ({ model, payload }, config) => {
        const modelId = assertAnthropicPublisher(model.upstreamModelId);
        return {
          method: 'POST',
          url: vertexAnthropicMessagesUrl(config, modelId),
          headers: JSON_HEADERS,
          body: {
            kind: 'json',
            value: {
              ...stripModelField(payload),
              anthropic_version: VERTEX_ANTHROPIC_VERSION,
              stream: true,
            },
          },
        };
      }),
      attachAnthropicBetaHeaderStage,
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `vertex:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildVertexHttpRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => {
        const modelId = assertAnthropicPublisher(model.upstreamModelId);
        return {
          method: 'POST',
          url: vertexAnthropicCountTokensUrl(config),
          headers: JSON_HEADERS,
          body: {
            kind: 'json',
            value: {
              ...payload,
              anthropic_version: VERTEX_ANTHROPIC_VERSION,
              model: modelId,
            },
          },
        };
      }),
      attachAnthropicBetaHeaderStage,
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  geminiGenerateContent: compose({
    name: `vertex:${PROTOCOL_OPS.geminiGenerateContent.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContent],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildVertexHttpRequest('geminiGenerateContent', ({ model, payload }, config) => ({
        method: 'POST',
        url: vertexGeminiUrl(config, model.upstreamModelId, 'streamGenerateContent'),
        headers: JSON_HEADERS,
        body: { kind: 'json', value: payload },
      })),
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage('geminiGenerateContent'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  geminiGenerateContentCountTokens: compose({
    name: `vertex:${PROTOCOL_OPS.geminiGenerateContentCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildVertexHttpRequest('geminiGenerateContentCountTokens', ({ model, payload }, config) => {
        const { contents, systemInstruction, tools, generationConfig } = payload;
        // Vertex countTokens takes the counted fields at its top level and
        // rejects the rest of a generate request, unlike the Gemini API's
        // `generateContentRequest` envelope.
        // https://docs.cloud.google.com/vertex-ai/docs/reference/rest/v1/projects.locations.publishers.models/countTokens
        return {
          method: 'POST',
          url: vertexGeminiUrl(config, model.upstreamModelId, 'countTokens'),
          headers: JSON_HEADERS,
          body: {
            kind: 'json',
            value: {
              contents,
              ...(systemInstruction !== undefined ? { systemInstruction } : {}),
              ...(tools !== undefined ? { tools } : {}),
              ...(generationConfig !== undefined ? { generationConfig } : {}),
            },
          },
        };
      }),
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage('geminiGenerateContentCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `vertex:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildVertexHttpRequest('decision', ({ model, payload }, config) => ({
        method: 'POST',
        url: vertexDecisionsUrl(config),
        headers: JSON_HEADERS,
        body: { kind: 'json', value: serializeDecisionRequest(requireDecisionTarget(model).protocol, model.upstreamModelId, payload) },
      })),
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
