import { parseAzureUpstreamConfig, type AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { anthropicHeaders, openAiHeaders } from './lib/headers.ts';
import { fillEmptyNamespaceDescriptions } from './lib/namespace-descriptions.ts';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelPathOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  attachAnthropicBetaHeaderStages,
  createDecodeProtocolResponseStage,
  createPrepareRequestStage,
  joinBaseAndPath,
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
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

// gpt-image-2 (released 2026-04-21) and the gpt-image-1 family are exposed
// only under Azure's preview lifecycle today. We will drop the query suffix
// once Azure promotes the image endpoints to the GA default.
const AZURE_IMAGES_QUERY = 'api-version=preview';

const parseAzureConfigFromSnapshot = (upstream: UpstreamSnapshot): AzureUpstreamConfig => {
  if (upstream.kind !== 'azure') {
    throw new Error(`Expected azure upstream record, got ${upstream.kind}`);
  }
  return parseAzureUpstreamConfig(upstream.config);
};

const prepareAzureRequest = <Op extends UpstreamOp>(
  op: Op,
  prepare: (input: PrepareRequestInput<Op>, config: AzureUpstreamConfig) => OutboundHttpRequest,
) =>
  createPrepareRequestStage(op, {
    name: `azure:${UPSTREAM_OPS[op].slug}:prepare-request`,
    prepare: input => prepare(input, parseAzureConfigFromSnapshot(input.upstream)),
  });

export const azurePipelines = {
  openaiCompletions: upstreamOpSpaces.openaiCompletions.compose(`azure:${UPSTREAM_OPS.openaiCompletions.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiCompletions', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/completions'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiChatCompletions: upstreamOpSpaces.openaiChatCompletions.compose(`azure:${UPSTREAM_OPS.openaiChatCompletions.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiChatCompletions', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/chat/completions'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: upstreamOpSpaces.openaiResponses.compose(`azure:${UPSTREAM_OPS.openaiResponses.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiResponses', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/responses'),
        method: 'POST',
        headers: openAiHeaders(config),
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

  openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.compose(`azure:${UPSTREAM_OPS.openaiResponsesCompact.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiResponsesCompact', ({ model, payload }, config) => ({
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
      })),
      createDecodeProtocolResponseStage('openaiResponsesCompact'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: upstreamOpSpaces.anthropicMessages.compose(`azure:${UPSTREAM_OPS.anthropicMessages.slug}`, {
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages'),
        method: 'POST',
        headers: anthropicHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStages.anthropicMessages,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.compose(
    `azure:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    {
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareAzureRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => ({
          url: joinBaseAndPath(azureAnthropicBaseUrl(config.endpoint), '/v1/messages/count_tokens'),
          method: 'POST',
          headers: anthropicHeaders(config),
          body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
        })),
        attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
        createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  openaiEmbeddings: upstreamOpSpaces.openaiEmbeddings.compose(`azure:${UPSTREAM_OPS.openaiEmbeddings.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiEmbeddings', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/embeddings'),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesGenerations: upstreamOpSpaces.openaiImagesGenerations.compose(`azure:${UPSTREAM_OPS.openaiImagesGenerations.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiImagesGenerations', ({ model, payload }, config) => ({
        url: azureOpenAiV1Url(config.endpoint, '/images/generations', AZURE_IMAGES_QUERY),
        method: 'POST',
        headers: openAiHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiImagesGenerations'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiImagesEdits: upstreamOpSpaces.openaiImagesEdits.compose(`azure:${UPSTREAM_OPS.openaiImagesEdits.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('openaiImagesEdits', ({ model, payload }, config) => {
        const body = serializeOpenAIImagesEditsRequest(payload, model.upstreamModelId);
        return {
          url: azureOpenAiV1Url(config.endpoint, '/images/edits', AZURE_IMAGES_QUERY),
          method: 'POST',
          headers: openAiHeaders(config, body.kind),
          body,
        };
      }),
      createDecodeProtocolResponseStage('openaiImagesEdits'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiAudioTranscriptions: upstreamOpSpaces.openaiAudioTranscriptions.compose(
    `azure:${UPSTREAM_OPS.openaiAudioTranscriptions.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareAzureRequest('openaiAudioTranscriptions', ({ model, payload }, config) => {
          const body = serializeModelPathOpenAIAudioTranscriptionRequest(payload);
          return {
            url: azureDeploymentScopedOpenAIAudioTranscriptionUrl(config.endpoint, model.upstreamModelId),
            method: 'POST',
            headers: openAiHeaders(config, body.kind),
            body,
          };
        }),
        createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  decision: upstreamOpSpaces.decision.compose(`azure:${UPSTREAM_OPS.decision.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareAzureRequest('decision', ({ model, payload }, config) => {
        const target = model.decisionTarget;
        if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
        const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
        return {
          url: joinBaseAndPath(azureResourceRootUrl(config.endpoint), path),
          method: 'POST',
          headers: openAiHeaders(config),
          body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
