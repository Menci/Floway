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
  type CustomAnthropicRequest,
  type CustomStandardOp,
  type PreparedCustomHttpRequest,
} from './stages/prepare-request.ts';
import { defineSpace, type PickSpec } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import type { GeminiCountTokensPayload } from '@floway-dev/protocols/gemini-generate-content';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { DEFAULT_RERANK_PATHS, serializeRerankRequest } from '@floway-dev/protocols/rerank';
import {
  createSendHttpStage,
  joinBaseAndPath,
  UPSTREAM_ANTHROPIC_OPEN_REQUEST,
  UPSTREAM_OPEN_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
  type UpstreamOpBaseRequest,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const composeCustomPipeline = <Op extends CustomStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
) =>
  upstreamOpSpace(op).compose(`custom:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCustomPrepareRequestStage(op, build),
      createSendHttpStage(op),
    ],
  });

const composeCustomAnthropicPipeline = <Op extends CustomAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<CustomAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_OPEN_REQUEST>,
    config: CustomUpstreamConfig,
  ) => PreparedCustomHttpRequest,
) =>
  defineSpace<CustomAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().compose(`custom:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_ANTHROPIC_OPEN_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createCustomAnthropicPrepareRequestStage(op, build),
      createSendHttpStage(op),
    ],
  });

export const customPipelines = {
  alphaSearch: composeCustomPipeline(
    'alphaSearch',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/alpha/search')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiCompletions: composeCustomPipeline(
    'openaiCompletions',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/completions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiChatCompletions: composeCustomPipeline(
    'openaiChatCompletions',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/chat/completions')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponses: composeCustomPipeline(
    'openaiResponses',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/responses')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponsesCompact: composeCustomPipeline(
    'openaiResponsesCompact',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/responses', '/compact')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
    }),
  ),

  anthropicMessages: composeCustomAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/messages')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'x-api-key', httpHeaders, { anthropicBeta }),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  anthropicMessagesCountTokens: composeCustomAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, derivedPathFor(config, '/messages', '/count_tokens')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'x-api-key', httpHeaders, { anthropicBeta }),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  geminiGenerateContent: composeCustomPipeline(
    'geminiGenerateContent',
    ({ model, payload, 'http.headers': httpHeaders }, config) => {
      const modelId = geminiModelIdOf(model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, geminiGenerateContentPath(config, modelId, 'streamGenerateContent')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'x-goog-api-key', httpHeaders),
        body: { kind: 'json', value: payload },
        ...(modelId === model.upstreamModelId ? {} : { usageModelKey: modelId }),
      };
    },
  ),

  geminiGenerateContentCountTokens: composeCustomPipeline(
    'geminiGenerateContentCountTokens',
    ({ model, payload, 'http.headers': httpHeaders }, config) => {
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
        headers: resolveCustomHeaders(config, 'x-goog-api-key', httpHeaders),
        body: { kind: 'json', value: request },
      };
    },
  ),

  openaiEmbeddings: composeCustomPipeline(
    'openaiEmbeddings',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/embeddings')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesGenerations: composeCustomPipeline(
    'openaiImagesGenerations',
    ({ model, payload, 'http.headers': httpHeaders }, config) => ({
      url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/generations')),
      method: 'POST',
      headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesEdits: composeCustomPipeline(
    'openaiImagesEdits',
    ({ model, payload, 'http.headers': httpHeaders }, config) => {
      const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/images/edits')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', httpHeaders, { bodyKind: body.kind }),
        body,
      };
    },
  ),

  openaiAudioTranscriptions: composeCustomPipeline(
    'openaiAudioTranscriptions',
    ({ model, payload, 'http.headers': httpHeaders }, config) => {
      const body = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, pathOverrideFor(config, '/audio/transcriptions')),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', httpHeaders, { bodyKind: body.kind }),
        body,
      };
    },
  ),

  rerank: composeCustomPipeline(
    'rerank',
    ({ model, payload, 'http.headers': httpHeaders }, config) => {
      const target = model.rerankTarget;
      if (target === undefined) throw new Error(`Rerank model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_RERANK_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
        body: { kind: 'json', value: serializeRerankRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),

  decision: composeCustomPipeline(
    'decision',
    ({ model, payload, 'http.headers': httpHeaders }, config) => {
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: resolveCustomHeaders(config, 'bearer', httpHeaders),
        body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),
} satisfies UpstreamPipelineMap;
