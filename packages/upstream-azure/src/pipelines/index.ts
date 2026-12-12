import { parseAzureConfigFromSnapshot, type AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { anthropicHeaders, openAIHeaders } from './lib/headers.ts';
import { compose } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelPathOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  fillEmptyNamespaceDescriptions,
  toCompactPayloadShape,
} from '@floway-dev/protocols/openai-responses';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeProtocolResponseStage,
  createManageOpenAIResponsesSessionStage,
  hasFlag,
  joinBaseAndPath,
  OPERATION_RESPONSE,
  PROTOCOL_OPS,
  protocolOpSpaces,
  readHttpResponseStage,
  requireDecisionTarget,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type ProtocolOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

// Azure OpenAI retains stored Responses API data for 30 days by default.
// https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/responses
const AZURE_OPENAI_RESPONSES_RETENTION_SECONDS = 30 * 24 * 60 * 60;

// gpt-image-2 (released 2026-04-21) and the gpt-image-1 family are exposed
// only under Azure's preview lifecycle today. We will drop the query suffix
// once Azure promotes the image endpoints to the GA default.
const AZURE_IMAGES_QUERY = 'api-version=preview';

const buildAzureHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: AzureUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `azure:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseAzureConfigFromSnapshot(input.upstream)),
  });

export const azurePipelines = {
  openaiCompletions: compose({
    name: `azure:${PROTOCOL_OPS.openaiCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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

  // Azure OpenAI still enforces the former namespace-description minLength.
  // https://github.com/openai/codex/issues/37380
  openaiResponses: compose({
    name: `azure:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      createManageOpenAIResponsesSessionStage({
        name: `azure:${PROTOCOL_OPS.openaiResponses.slug}:manage-session`,
        resolveRetentionSeconds: (_upstream, model) =>
          hasFlag(model, 'openai-responses-store-false') ? 0 : AZURE_OPENAI_RESPONSES_RETENTION_SECONDS,
      }),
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
    name: `azure:${PROTOCOL_OPS.openaiResponsesCompact.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponsesCompact],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.openaiImagesGenerations.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesGenerations],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.openaiImagesEdits.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiImagesEdits],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `azure:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildAzureHttpRequest('decision', ({ model, payload }, config) => {
        const decisionTarget = requireDecisionTarget(model);
        const path = decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol];
        return {
          url: joinBaseAndPath(azureResourceRootUrl(config.endpoint), path),
          method: 'POST',
          headers: openAIHeaders(config),
          body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
