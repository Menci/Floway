import type { VertexUpstreamConfig } from '../config.ts';
import {
  vertexAnthropicCountTokensUrl,
  vertexAnthropicMessagesUrl,
  vertexGeminiUrl,
  vertexOpenAIChatCompletionsUrl,
} from '../endpoints.ts';
import { assertAnthropicPublisher } from '../model-id.ts';
import { anthropicHeaders, JSON_HEADERS } from './lib/headers.ts';
import { openAIModelField, stripModelField, VERTEX_ANTHROPIC_VERSION } from './lib/payload.ts';
import { vertexAuthenticateRequestStage } from './stages/authenticate-request.ts';
import {
  createVertexAnthropicPrepareRequestStage,
  createVertexPrepareRequestStage,
  type VertexAnthropicOp,
  type VertexStandardOp,
} from './stages/prepare-request.ts';
import type { PickSpec, Space } from '@floway-dev/pipeline';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type OutboundHttpRequest,
  type UpstreamBaseRequest,
  type UpstreamOpMap,
  type UpstreamPipelineMap,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const composeVertexPipeline = <Op extends VertexStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => OutboundHttpRequest,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`vertex:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createVertexPrepareRequestStage(op, build),
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

const composeVertexAnthropicPipeline = <Op extends VertexAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: VertexUpstreamConfig,
  ) => OutboundHttpRequest,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`vertex:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createVertexAnthropicPrepareRequestStage(op, build),
      vertexAuthenticateRequestStage,
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

export const vertexPipelines = {
  openaiChatCompletions: composeVertexPipeline(
    'openaiChatCompletions',
    ({ model, payload }, config) => ({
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
    }),
  ),

  anthropicMessages: composeVertexAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta }, config) => {
      const modelId = assertAnthropicPublisher(model.upstreamModelId);
      return {
        method: 'POST',
        url: vertexAnthropicMessagesUrl(config, modelId),
        headers: anthropicHeaders(anthropicBeta),
        body: {
          kind: 'json',
          value: {
            ...stripModelField(payload),
            anthropic_version: VERTEX_ANTHROPIC_VERSION,
            stream: true,
          },
        },
      };
    },
  ),

  anthropicMessagesCountTokens: composeVertexAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta }, config) => {
      const modelId = assertAnthropicPublisher(model.upstreamModelId);
      return {
        method: 'POST',
        url: vertexAnthropicCountTokensUrl(config),
        headers: anthropicHeaders(anthropicBeta),
        body: {
          kind: 'json',
          value: {
            ...payload,
            anthropic_version: VERTEX_ANTHROPIC_VERSION,
            model: modelId,
          },
        },
      };
    },
  ),

  geminiGenerateContent: composeVertexPipeline(
    'geminiGenerateContent',
    ({ model, payload }, config) => ({
      method: 'POST',
      url: vertexGeminiUrl(config, model.upstreamModelId, 'streamGenerateContent'),
      headers: JSON_HEADERS,
      body: { kind: 'json', value: payload },
    }),
  ),

  geminiGenerateContentCountTokens: composeVertexPipeline(
    'geminiGenerateContentCountTokens',
    ({ model, payload }, config) => {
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
    },
  ),
} satisfies UpstreamPipelineMap;
