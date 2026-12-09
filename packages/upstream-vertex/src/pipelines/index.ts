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
import type { HttpHeaders } from '@floway-dev/pipeline';
import {
  attachAnthropicBetaHeaderStages,
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_REQUEST,
  UPSTREAM_OPS,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type OutboundHttpRequest,
  type PrepareRequestInput,
  type UpstreamOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const JSON_HEADERS: HttpHeaders = [['content-type', 'application/json']];

const prepareVertexRequest = <Op extends UpstreamOp>(
  op: Op,
  prepare: (input: PrepareRequestInput<Op>, config: VertexUpstreamConfig) => OutboundHttpRequest,
) =>
  createPrepareRequestStage(op, {
    name: `vertex:${UPSTREAM_OPS[op].slug}:prepare-request`,
    prepare: input => prepare(input, parseVertexUpstreamSnapshot(input.upstream).config),
  });

export const vertexPipelines = {
  openaiChatCompletions: upstreamOpSpaces.openaiChatCompletions.compose(
    `vertex:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareVertexRequest('openaiChatCompletions', ({ model, payload }, config) => ({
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
    },
  ),

  anthropicMessages: upstreamOpSpaces.anthropicMessages.compose(`vertex:${UPSTREAM_OPS.anthropicMessages.slug}`, {
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareVertexRequest('anthropicMessages', ({ model, payload }, config) => {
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
      attachAnthropicBetaHeaderStages.anthropicMessages,
      createDecodeProtocolResponseStage('anthropicMessages'),
      vertexAuthenticateRequestStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.compose(
    `vertex:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    {
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareVertexRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => {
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
        attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
        createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
        vertexAuthenticateRequestStage,
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  geminiGenerateContent: upstreamOpSpaces.geminiGenerateContent.compose(
    `vertex:${UPSTREAM_OPS.geminiGenerateContent.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareVertexRequest('geminiGenerateContent', ({ model, payload }, config) => ({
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
    },
  ),

  geminiGenerateContentCountTokens: upstreamOpSpaces.geminiGenerateContentCountTokens.compose(
    `vertex:${UPSTREAM_OPS.geminiGenerateContentCountTokens.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareVertexRequest('geminiGenerateContentCountTokens', ({ model, payload }, config) => {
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
    },
  ),
} satisfies UpstreamPipelineMap;
