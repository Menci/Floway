import type { AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { anthropicHeaders, openAiHeaders } from './lib/headers.ts';
import { fillEmptyNamespaceDescriptions } from './lib/namespace-descriptions.ts';
import {
  createAzureAnthropicPrepareRequestStage,
  createAzurePrepareRequestStage,
  type AzureAnthropicOp,
  type AzureStandardOp,
} from './stages/prepare-request.ts';
import type { PickSpec, Space } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelPathOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  joinBaseAndPath,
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

// gpt-image-2 (released 2026-04-21) and the gpt-image-1 family are exposed
// only under Azure's preview lifecycle today. We will drop the query suffix
// once Azure promotes the image endpoints to the GA default.
const AZURE_IMAGES_QUERY = 'api-version=preview';

const composeAzurePipeline = <Op extends AzureStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => OutboundHttpRequest,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamBaseRequest & Pick<UpstreamOpMap[Op]['request'], 'payload'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`azure:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createAzurePrepareRequestStage(op, build),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

const composeAzureAnthropicPipeline = <Op extends AzureAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamRequest<'anthropicMessages'>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: AzureUpstreamConfig,
  ) => OutboundHttpRequest,
) =>
  (upstreamOpSpaces[op] as unknown as Space<
    UpstreamRequest<'anthropicMessages'>,
    UpstreamResponse<Op>,
    UpstreamServices
  >).compose(`azure:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createAzureAnthropicPrepareRequestStage(op, build),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

export const azurePipelines = {
  openaiCompletions: composeAzurePipeline(
    'openaiCompletions',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/completions'),
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiChatCompletions: composeAzurePipeline(
    'openaiChatCompletions',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/chat/completions'),
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponses: composeAzurePipeline(
    'openaiResponses',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/responses'),
      method: 'POST',
      headers: openAiHeaders(config),
      body: {
        kind: 'json',
        value: { ...fillEmptyNamespaceDescriptions(payload), stream: true, model: model.upstreamModelId },
      },
    }),
  ),

  openaiResponsesCompact: composeAzurePipeline(
    'openaiResponsesCompact',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/responses/compact'),
      method: 'POST',
      headers: openAiHeaders(config),
      body: {
        kind: 'json',
        value: {
          ...toCompactPayloadShape(fillEmptyNamespaceDescriptions(payload)),
          model: model.upstreamModelId,
        },
      },
    }),
  ),

  anthropicMessages: composeAzureAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta }, config) => ({
      url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages'),
      method: 'POST',
      headers: anthropicHeaders(config, anthropicBeta),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  anthropicMessagesCountTokens: composeAzureAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta }, config) => ({
      url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages/count_tokens'),
      method: 'POST',
      headers: anthropicHeaders(config, anthropicBeta),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiEmbeddings: composeAzurePipeline(
    'openaiEmbeddings',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/embeddings'),
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesGenerations: composeAzurePipeline(
    'openaiImagesGenerations',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/images/generations', AZURE_IMAGES_QUERY),
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiImagesEdits: composeAzurePipeline(
    'openaiImagesEdits',
    ({ model, payload }, config) => {
      const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/images/edits', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAiHeaders(config, body.kind),
        body,
      };
    },
  ),

  openaiAudioTranscriptions: composeAzurePipeline(
    'openaiAudioTranscriptions',
    ({ model, payload }, config) => {
      const body = serializeModelPathOpenAIAudioTranscriptionRequest(payload);
      return {
        url: azureDeploymentScopedOpenAIAudioTranscriptionUrl(config.endpoint, model.upstreamModelId),
        method: 'POST',
        headers: openAiHeaders(config, body.kind),
        body,
      };
    },
  ),

  decision: composeAzurePipeline(
    'decision',
    ({ model, payload }, config) => {
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(azureResourceRootUrl(config.endpoint), path),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  ),
} satisfies UpstreamPipelineMap;
