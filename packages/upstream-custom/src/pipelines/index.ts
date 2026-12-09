import type { CustomUpstreamConfig } from '../config.ts';
import {
  derivedPathFor,
  geminiGenerateContentPath,
  geminiModelIdOf,
  pathOverrideFor,
} from '../fetch.ts';
import { resolveCustomHeaders } from './lib/headers.ts';
import {
  createCustomAnthropicPrepareRequestStage,
  createCustomPrepareRequestStage,
  type CustomAnthropicOp,
  type CustomStandardOp,
  type PreparedCustomHttpRequest,
} from './stages/prepare-request.ts';
import type { PickSpec, Space } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  joinBaseAndPath,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamBaseRequest,
  type UpstreamModel,
  type UpstreamOpMap,
  type UpstreamPipelineMap,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const geminiResponseModel = (
  model: UpstreamModel,
  modelId: string,
): { readonly model?: UpstreamModel } =>
  modelId === model.upstreamModelId ? {} : { model: { ...model, upstreamModelId: modelId } };

const composeCustomPipeline = <Op extends CustomStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`custom:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCustomPrepareRequestStage(op, build),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

const composeCustomAnthropicPipeline = <Op extends CustomAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`custom:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCustomAnthropicPrepareRequestStage(op, build),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

export const customPipelines = {
  alphaSearch: composeCustomPipeline(
    'alphaSearch',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/alpha/search')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiCompletions: composeCustomPipeline(
    'openaiCompletions',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/completions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiChatCompletions: composeCustomPipeline(
    'openaiChatCompletions',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponses: composeCustomPipeline(
    'openaiResponses',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponsesCompact: composeCustomPipeline(
    'openaiResponsesCompact',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/responses', '/compact')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
    }),
  ),

  anthropicMessages: composeCustomAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, { anthropicBeta }),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  anthropicMessagesCountTokens: composeCustomAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/messages', '/count_tokens')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'x-api-key', inboundHeaders, { anthropicBeta }),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  geminiGenerateContent: composeCustomPipeline(
    'geminiGenerateContent',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const modelId = geminiModelIdOf(model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'streamGenerateContent')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', inboundHeaders),
        body: { kind: 'json', value: payload },
        ...geminiResponseModel(model, modelId),
      };
    },
  ),

  geminiGenerateContentCountTokens: composeCustomPipeline(
    'geminiGenerateContentCountTokens',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const modelId = geminiModelIdOf(model.upstreamModelId);
      // countTokens reads only `contents` or a whole `generateContentRequest`,
      // and rejects generate fields at its top level. The envelope counts the
      // system instruction, tools, and config too, and requires the model name.
      // https://ai.google.dev/api/tokens#method:-models.counttokens
      const request: GeminiCountTokensPayload = {
        generateContentRequest: { ...payload, model: `models/${modelId}` },
      };
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'countTokens')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', inboundHeaders),
        body: { kind: 'json', value: request },
        ...geminiResponseModel(model, modelId),
      };
    },
  ),

  openaiEmbeddings: composeCustomPipeline(
    'openaiEmbeddings',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/embeddings')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesGenerations: composeCustomPipeline(
    'openaiImagesGenerations',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesEdits: composeCustomPipeline(
    'openaiImagesEdits',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders, { bodyKind: body.kind }),
        body,
      };
    },
  ),

  openaiAudioTranscriptions: composeCustomPipeline(
    'openaiAudioTranscriptions',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const body = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders, { bodyKind: body.kind }),
        body,
      };
    },
  ),

  rerank: composeCustomPipeline(
    'rerank',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const target = model.rerankTarget;
      if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_RERANK_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: { kind: 'json', value: serializeRerankRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),

  decision: composeCustomPipeline(
    'decision',
    ({ model, payload, 'inbound.http.headers': inboundHeaders }, config) => {
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', inboundHeaders),
        body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),
} satisfies UpstreamPipelineMap;
