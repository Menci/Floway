import type { AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { parseAzureConfigFromSnapshot } from './lib/config.ts';
import { anthropicHeaders, openAIHeaders } from './lib/headers.ts';
import { fillEmptyNamespaceDescriptions } from './lib/namespace-descriptions.ts';
import { compose } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelPathOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  joinBaseAndPath,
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

// gpt-image-2 (released 2026-04-21) and the gpt-image-1 family are exposed
// only under Azure's preview lifecycle today. We will drop the query suffix
// once Azure promotes the image endpoints to the GA default.
const AZURE_IMAGES_QUERY = 'api-version=preview';

const buildAzureHttpRequest = <Op extends UpstreamOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: AzureUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `azure:${UPSTREAM_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseAzureConfigFromSnapshot(input.upstream)),
  });

export const azurePipelines = {
  openaiCompletions: compose({
    name: `azure:${UPSTREAM_OPS.openaiCompletions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiCompletions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiCompletions', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/completions'),
        method: 'POST',
        headers: openAIHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiChatCompletions: compose({
    name: `azure:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiChatCompletions', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/chat/completions'),
        method: 'POST',
        headers: openAIHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `azure:${UPSTREAM_OPS.openaiResponses.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiResponses', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/responses'),
        method: 'POST',
        headers: openAIHeaders(config),
        body: {
          kind: 'json',
          value: { ...fillEmptyNamespaceDescriptions(payload), stream: true, model: model.upstreamModelId },
        },
      })),
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponsesCompact: compose({
    name: `azure:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponsesCompact],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiResponsesCompact', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/responses/compact'),
        method: 'POST',
        headers: openAIHeaders(config),
        body: {
          kind: 'json',
          value: {
            ...toCompactPayloadShape(fillEmptyNamespaceDescriptions(payload)),
            model: model.upstreamModelId,
          },
        },
      })),
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `azure:${UPSTREAM_OPS.anthropicMessages.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages'),
        method: 'POST',
        headers: anthropicHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: compose({
    name: `azure:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => ({
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages/count_tokens'),
        method: 'POST',
        headers: anthropicHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiEmbeddings: compose({
    name: `azure:${UPSTREAM_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiEmbeddings],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiEmbeddings', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/embeddings'),
        method: 'POST',
        headers: openAIHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesGenerations: compose({
    name: `azure:${UPSTREAM_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiImagesGenerations],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiImagesGenerations', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/images/generations', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAIHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: compose({
    name: `azure:${UPSTREAM_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiImagesEdits],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiImagesEdits', ({ model, payload }, config) => {
        const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
        return {
          url: azureOpenAiV1Url(config.endpoint, '/images/edits', AZURE_IMAGES_QUERY),
          method: 'POST',
          headers: openAIHeaders(config, body.kind),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiAudioTranscriptions: compose({
    name: `azure:${UPSTREAM_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiAudioTranscriptions', ({ model, payload }, config) => {
        const body = serializeModelPathOpenAIAudioTranscriptionRequest(payload);
        return {
          url: azureDeploymentScopedOpenAIAudioTranscriptionUrl(config.endpoint, model.upstreamModelId),
          method: 'POST',
          headers: openAIHeaders(config, body.kind),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `azure:${UPSTREAM_OPS.decision.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildAzureHttpRequest('decision', ({ model, payload }, config) => {
        const target = model.decisionTarget;
        if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
        const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
        return {
          url: joinBaseAndPath(azureResourceRootUrl(config.endpoint), path),
          method: 'POST',
          headers: openAIHeaders(config),
          body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
