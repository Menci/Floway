import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { createFillEmptyNamespaceDescriptionsStage } from './chat/openai-responses/stages/fill-empty-namespace-descriptions.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  joinBaseAndPath,
  serializeModelPathOpenAIAudioTranscriptionRequest,
  serializeOpenAIImagesEditsRequest,
  type UpstreamPipelineMap,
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

export const azurePipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeUpstreamPipeline({
    op: 'openaiChatCompletions',
    name: 'azure:openai-chat-completions',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/chat/completions'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      };
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'azure:openai-responses',
    before: [createFillEmptyNamespaceDescriptionsStage('openaiResponses')],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/responses'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      };
    },
  }),

  openaiResponsesCompact: composeUpstreamPipeline({
    op: 'openaiResponsesCompact',
    name: 'azure:openai-responses-compact',
    before: [createFillEmptyNamespaceDescriptionsStage('openaiResponsesCompact')],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/responses/compact'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
      };
    },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'azure:anthropic-messages',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages'),
        method: 'POST',
        headers: anthropicHeaders(config, payload.anthropicBeta),
        body: { kind: 'json', value: { ...payload.body, stream: true, model: model.upstreamModelId } },
      };
    },
  }),

  anthropicMessagesCountTokens: composeUpstreamPipeline({
    op: 'anthropicMessagesCountTokens',
    name: 'azure:anthropic-messages-count-tokens',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages/count_tokens'),
        method: 'POST',
        headers: anthropicHeaders(config, payload.anthropicBeta),
        body: { kind: 'json', value: { ...payload.body, model: model.upstreamModelId } },
      };
    },
  }),

  openaiCompletions: composeUpstreamPipeline({
    op: 'openaiCompletions',
    name: 'azure:openai-completions',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/completions'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
  }),

  openaiEmbeddings: composeUpstreamPipeline({
    op: 'openaiEmbeddings',
    name: 'azure:openai-embeddings',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/embeddings'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
  }),

  openaiImagesGenerations: composeUpstreamPipeline({
    op: 'openaiImagesGenerations',
    name: 'azure:openai-images-generations',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/images/generations', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
  }),

  openaiImagesEdits: composeUpstreamPipeline({
    op: 'openaiImagesEdits',
    name: 'azure:openai-images-edits',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/images/edits', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAiHeaders(config),
        body: serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId),
      };
    },
  }),

  openaiAudioTranscriptions: composeUpstreamPipeline({
    op: 'openaiAudioTranscriptions',
    name: 'azure:openai-audio-transcriptions',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureDeploymentScopedOpenAIAudioTranscriptionUrl(config.endpoint, model.upstreamModelId),
        method: 'POST',
        headers: openAiHeaders(config),
        body: serializeModelPathOpenAIAudioTranscriptionRequest(payload),
      };
    },
  }),

  decision: composeUpstreamPipeline({
    op: 'decision',
    name: 'azure:decision',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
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
  }),
};
