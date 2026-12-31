import { parseVertexUpstreamSnapshot, type VertexUpstreamConfig } from '../config.ts';
import {
  vertexAnthropicCountTokensUrl,
  vertexAnthropicMessagesUrl,
  vertexDecisionsUrl,
  vertexGeminiUrl,
  vertexOpenAIChatCompletionsUrl,
} from '../endpoints.ts';
import { vertexAuthenticateRequestStage } from './stages/authenticate-request.ts';
import { compose, type HttpHeaders, type Pipeline, type Result, type Space, type SpaceStep } from '@floway-dev/pipeline';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  protocolOpSpaces,
  requireDecisionTarget,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  PROTOCOL_OPS,
  OPERATION_RESPONSE,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OperationError,
  type OperationOk,
  type OperationResponse,
  type OutboundHttpRequest,
  type ProtocolOp,
  type ProtocolOpMap,
  type UpstreamModel,
  type UpstreamPipelineMap,
  type UpstreamServices,
  type UpstreamSnapshot,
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
  const { model: _model, ...rest } = payload as Record<string, unknown>;
  return rest;
};

const buildVertexHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: VertexUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `vertex:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseVertexUpstreamSnapshot(input.upstream).config),
  });

type ClosedVertexPipeline<Op extends ProtocolOp> = Pipeline<
  { upstream: UpstreamSnapshot; model: UpstreamModel } & ProtocolOpMap[Op]['request'],
  OperationResponse<Op>,
  UpstreamServices
>;

type AnyOperationResult = Result<OperationOk<unknown>, OperationError<unknown>>;

type ErasedOpSpace = Space<
  { payload: unknown; anthropicBeta: readonly string[] },
  { response: AnyOperationResult }
>;

type AnyOpStep = SpaceStep<
  { payload: unknown; anthropicBeta: readonly string[] },
  { response: AnyOperationResult },
  UpstreamServices
>;

const opStep = (step: unknown): AnyOpStep => step as AnyOpStep;

const composeVertexPipeline = <
  Op extends Exclude<ProtocolOp, 'openaiResponses' | 'anthropicMessages' | 'anthropicMessagesCountTokens'>,
>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: VertexUpstreamConfig) => OutboundHttpRequest,
): ClosedVertexPipeline<Op> =>
  compose({
    name: `vertex:${PROTOCOL_OPS[op].slug}`,
    spaces: [upstreamSpace, protocolOpSpaces[op] as unknown as ErasedOpSpace],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      opStep(buildVertexHttpRequest(op, build)),
      vertexAuthenticateRequestStage,
      opStep(createDecodeProtocolResponseStage(op)),
      sendHttpStage,
    ],
  }) as unknown as ClosedVertexPipeline<Op>;

const composeVertexAnthropicPipeline = <Op extends 'anthropicMessages' | 'anthropicMessagesCountTokens'>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: VertexUpstreamConfig) => OutboundHttpRequest,
): ClosedVertexPipeline<Op> =>
  compose({
    name: `vertex:${PROTOCOL_OPS[op].slug}`,
    spaces: [upstreamSpace, protocolOpSpaces[op] as unknown as ErasedOpSpace],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      opStep(buildVertexHttpRequest(op, build)),
      attachAnthropicBetaHeaderStage,
      vertexAuthenticateRequestStage,
      opStep(createDecodeProtocolResponseStage(op)),
      sendHttpStage,
    ],
  }) as unknown as ClosedVertexPipeline<Op>;

export const vertexPipelines = {
  openaiChatCompletions: composeVertexPipeline('openaiChatCompletions', ({ model, payload }, config) => ({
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

  anthropicMessages: composeVertexAnthropicPipeline('anthropicMessages', ({ model, payload }, config) => {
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

  anthropicMessagesCountTokens: composeVertexAnthropicPipeline('anthropicMessagesCountTokens', ({ model, payload }, config) => {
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

  geminiGenerateContent: composeVertexPipeline('geminiGenerateContent', ({ model, payload }, config) => ({
    method: 'POST',
    url: vertexGeminiUrl(config, model.upstreamModelId, 'streamGenerateContent'),
    headers: JSON_HEADERS,
    body: { kind: 'json', value: payload },
  })),

  geminiGenerateContentCountTokens: composeVertexPipeline('geminiGenerateContentCountTokens', ({ model, payload }, config) => {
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

  decision: composeVertexPipeline('decision', ({ model, payload }, config) => ({
    method: 'POST',
    url: vertexDecisionsUrl(config),
    headers: JSON_HEADERS,
    body: { kind: 'json', value: serializeDecisionRequest(requireDecisionTarget(model).protocol, model.upstreamModelId, payload) },
  })),
} satisfies UpstreamPipelineMap;
