import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import {
  fillEmptyNamespaceDescriptionsCompactStage,
  fillEmptyNamespaceDescriptionsStage,
} from './chat/openai-responses/fill-empty-namespace-descriptions.ts';
import { secret, type HttpHeaders } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { decodeOpenAIAudioTranscriptionsStream } from '@floway-dev/protocols/openai-audio';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';
import { decodeOpenAIImagesStream } from '@floway-dev/protocols/openai-images';
import { decodeOpenAIResponsesStream, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  encodeJsonBody,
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

export const openAiHeaders = (config: AzureUpstreamConfig, contentType = 'application/json'): HttpHeaders => [
  ['api-key', secret(config.apiKey)],
  ['content-type', contentType],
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
    name: 'azure:openaiChatCompletions',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/chat/completions'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal, { payload }) =>
        decodeOpenAIChatCompletionsStream(bytes, { signal, expectedChoices: payload.n ?? 1 }),
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'azure:openaiResponses',
    before: [fillEmptyNamespaceDescriptionsStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/responses'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeOpenAIResponsesStream(bytes, { signal }),
    },
  }),

  openaiResponsesCompact: composeUpstreamPipeline({
    op: 'openaiResponsesCompact',
    name: 'azure:openaiResponsesCompact',
    before: [fillEmptyNamespaceDescriptionsCompactStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/responses/compact'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: encodeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'azure:anthropicMessages',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages'),
        method: 'POST',
        headers: anthropicHeaders(config, payload.anthropicBeta),
        body: encodeJsonBody({ ...payload.body, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
    },
  }),

  anthropicMessagesCountTokens: composeUpstreamPipeline({
    op: 'anthropicMessagesCountTokens',
    name: 'azure:anthropicMessagesCountTokens',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages/count_tokens'),
        method: 'POST',
        headers: anthropicHeaders(config, payload.anthropicBeta),
        body: encodeJsonBody({ ...payload.body, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  openaiCompletions: composeUpstreamPipeline({
    op: 'openaiCompletions',
    name: 'azure:openaiCompletions',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/completions'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAICompletionsStream(bytes, { signal }),
    },
  }),

  openaiEmbeddings: composeUpstreamPipeline({
    op: 'openaiEmbeddings',
    name: 'azure:openaiEmbeddings',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/embeddings'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  openaiImagesGenerations: composeUpstreamPipeline({
    op: 'openaiImagesGenerations',
    name: 'azure:openaiImagesGenerations',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/images/generations', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAiHeaders(config),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
    },
  }),

  openaiImagesEdits: composeUpstreamPipeline({
    op: 'openaiImagesEdits',
    name: 'azure:openaiImagesEdits',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      const serialized = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
      return {
        url: azureOpenAiV1Url(config.endpoint, '/images/edits', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAiHeaders(config, serialized.contentType),
        body: serialized.body,
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAIImagesStream(bytes, { signal }),
    },
  }),

  openaiAudioTranscriptions: composeUpstreamPipeline({
    op: 'openaiAudioTranscriptions',
    name: 'azure:openaiAudioTranscriptions',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      const serialized = serializeModelPathOpenAIAudioTranscriptionRequest(payload);
      return {
        url: azureDeploymentScopedOpenAIAudioTranscriptionUrl(config.endpoint, model.upstreamModelId),
        method: 'POST',
        headers: openAiHeaders(config, serialized.contentType),
        body: serialized.body,
      };
    },
    response: {
      mode: 'stream-or-bytes',
      decode: (bytes, signal) => decodeOpenAIAudioTranscriptionsStream(bytes, { signal }),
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
        body: encodeJsonBody(serializeDecisionRequest(target.protocol, model.upstreamModelId, payload)),
      };
    },
    response: { mode: 'bytes' },
  }),
};
