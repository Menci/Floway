import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { createFillEmptyNamespaceDescriptionsStage } from './chat/openai-responses/stages/fill-empty-namespace-descriptions.ts';
import { secret, type HttpHeaders, type Step } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelPathOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  createBuildHttpRequestStage,
  decodeProtocolResponseStage,
  joinBaseAndPath,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
  type BuiltUpstreamHttpRequest,
  type UpstreamOp,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamPipelineRequest,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// https://docs.anthropic.com/en/api/versioning
const ANTHROPIC_VERSION = '2023-06-01';

// gpt-image-2 (released 2026-04-21) and the gpt-image-1 family are exposed
// only under Azure's preview lifecycle today. We will drop the query suffix
// once Azure promotes the image endpoints to the GA default.
const AZURE_IMAGES_QUERY = 'api-version=preview';

const configFromSnapshot = (upstream: UpstreamSnapshot): AzureUpstreamConfig => {
  if (upstream.kind !== 'azure') throw new Error(`Expected azure upstream record, got ${upstream.kind}`);
  return parseAzureUpstreamConfig(upstream.config);
};

export const openAiHeaders = (config: AzureUpstreamConfig): HttpHeaders => [
  ['api-key', secret(config.apiKey)],
  ['content-type', 'application/json'],
];

export const anthropicHeaders = (config: AzureUpstreamConfig, anthropicBeta: readonly string[]): HttpHeaders => [
  ['x-api-key', secret(config.apiKey)],
  ['anthropic-version', ANTHROPIC_VERSION],
  ['content-type', 'application/json'],
  ...(anthropicBeta.length > 0 ? [['anthropic-beta', anthropicBeta.join(',')] as [string, string]] : []),
];

const composeAzurePipeline = <Op extends UpstreamOp>(
  op: Op,
  build: (req: UpstreamPipelineRequest<Op>, config: AzureUpstreamConfig) => BuiltUpstreamHttpRequest,
  before: readonly Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[] = [],
): UpstreamPipeline<Op, UpstreamServices> =>
  upstreamOpSpace(op).compose(`azure:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...before,
      createBuildHttpRequestStage(
        op,
        req => build(req, configFromSnapshot(req.upstream)),
        { name: `azure:${UPSTREAM_OP_SLUG[op]}:build-http-request` },
      ),
      decodeProtocolResponseStage(op),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

export const azurePipelines: UpstreamPipelineMap = {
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
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
    [createFillEmptyNamespaceDescriptionsStage('openaiResponses')],
  ),

  openaiResponsesCompact: composeAzurePipeline(
    'openaiResponsesCompact',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/responses/compact'),
      method: 'POST',
      headers: openAiHeaders(config),
      body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
    }),
    [createFillEmptyNamespaceDescriptionsStage('openaiResponsesCompact')],
  ),

  anthropicMessages: composeAzurePipeline(
    'anthropicMessages',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages'),
      method: 'POST',
      headers: anthropicHeaders(config, payload.anthropicBeta),
      body: { kind: 'json', value: { ...payload.body, stream: true, model: model.upstreamModelId } },
    }),
  ),

  anthropicMessagesCountTokens: composeAzurePipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages/count_tokens'),
      method: 'POST',
      headers: anthropicHeaders(config, payload.anthropicBeta),
      body: { kind: 'json', value: { ...payload.body, model: model.upstreamModelId } },
    }),
  ),

  openaiCompletions: composeAzurePipeline(
    'openaiCompletions',
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/completions'),
      method: 'POST',
      headers: openAiHeaders(config),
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
    ({ model, payload }, config) => ({
      url: azureOpenAiV1Url(config.endpoint, '/images/edits', AZURE_IMAGES_QUERY),
      method: 'POST',
      headers: openAiHeaders(config),
      body: serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId),
    }),
  ),

  openaiAudioTranscriptions: composeAzurePipeline(
    'openaiAudioTranscriptions',
    ({ model, payload }, config) => ({
      url: azureDeploymentScopedOpenAIAudioTranscriptionUrl(config.endpoint, model.upstreamModelId),
      method: 'POST',
      headers: openAiHeaders(config),
      body: serializeModelPathOpenAIAudioTranscriptionRequest(payload),
    }),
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
};
