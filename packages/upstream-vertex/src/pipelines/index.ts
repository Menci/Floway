import type { VertexUpstreamConfig } from '../config.ts';
import {
  vertexAnthropicCountTokensUrl,
  vertexAnthropicMessagesUrl,
  vertexGeminiUrl,
  vertexOpenAIChatCompletionsUrl,
} from '../endpoints.ts';
import { assertAnthropicPublisher } from '../model-id.ts';
import { parseVertexUpstreamSnapshot } from './lib/config.ts';
import { openAIModelField, stripModelField, VERTEX_ANTHROPIC_VERSION } from './lib/payload.ts';
import { vertexAuthenticateRequestStage } from './stages/authenticate-request.ts';
import { compose, type HttpHeaders } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamBaseSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type UpstreamOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const JSON_HEADERS: HttpHeaders = [['content-type', 'application/json']];

const buildVertexHttpRequest = <Op extends UpstreamOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: VertexUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `vertex:${UPSTREAM_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseVertexUpstreamSnapshot(input.upstream).config),
  });

export const vertexPipelines = {
  openaiChatCompletions: compose({
    name: `vertex:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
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
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      vertexAuthenticateRequestStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `vertex:${UPSTREAM_OPS.anthropicMessages.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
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
      createDecodeProtocolResponseStage('anthropicMessages'),
      vertexAuthenticateRequestStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `vertex:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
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
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      vertexAuthenticateRequestStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  geminiGenerateContent: compose({
    name: `vertex:${UPSTREAM_OPS.geminiGenerateContent.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.geminiGenerateContent],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildVertexHttpRequest('geminiGenerateContent', ({ model, payload }, config) => ({
        method: 'POST',
        url: vertexGeminiUrl(config, model.upstreamModelId, 'streamGenerateContent'),
        headers: JSON_HEADERS,
        body: { kind: 'json', value: payload },
      })),
      createDecodeProtocolResponseStage('geminiGenerateContent'),
      vertexAuthenticateRequestStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  geminiGenerateContentCountTokens: compose({
    name: `vertex:${UPSTREAM_OPS.geminiGenerateContentCountTokens.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.geminiGenerateContentCountTokens],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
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
      createDecodeProtocolResponseStage('geminiGenerateContentCountTokens'),
      vertexAuthenticateRequestStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
