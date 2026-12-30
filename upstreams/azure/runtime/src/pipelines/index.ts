import { parseAzureConfigFromSnapshot, type AzureUpstreamConfig } from '../config.ts';
import {
  azureAnthropicBaseUrl,
  azureDeploymentScopedOpenAIAudioTranscriptionUrl,
  azureOpenAiV1Url,
  azureResourceRootUrl,
} from '../endpoint.ts';
import { anthropicHeaders, openAIHeaders } from './lib/headers.ts';
import { compose, defineStep, required } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import { serializeModelPathOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { serializeOpenAIImagesEditsRequest } from '@floway-dev/protocols/openai-images';
import {
  buildOpenAIResponsesWebSocketBody,
  fillEmptyNamespaceDescriptions,
  toCompactPayloadShape,
} from '@floway-dev/protocols/openai-responses';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
  createManageOpenAIResponsesSessionBranch,
  createSendOpenAIResponsesWebSocketStage,
  joinBaseAndPath,
  OPERATION_RESPONSE,
  PROTOCOL_OPS,
  protocolOpSpaces,
  readBytesStreamHttpResponseStage,
  readHttpResponseStage,
  requireDecisionTarget,
  sendHttpStage,
  toWebSocketUrl,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type ProtocolOp,
  type ProtocolOpMap,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

// Azure OpenAI retains stored Responses API data for 30 days by default.
// https://learn.microsoft.com/en-us/azure/ai-foundry/openai/how-to/responses
const AZURE_OPENAI_RESPONSES_RETENTION_SECONDS = 30 * 24 * 60 * 60;

// Azure OpenAI still enforces the former namespace-description minLength.
// https://github.com/openai/codex/issues/37380
const azureNormalizeOpenAIResponsesPayloadStage = defineStep({
  name: `azure:${PROTOCOL_OPS.openaiResponses.slug}:normalize-payload`,
  request: {
    needs: { payload: required<ProtocolOpMap['openaiResponses']['request']['payload']>() },
    provides: { payload: required<ProtocolOpMap['openaiResponses']['request']['payload']>() },
  },
  execute: (req, scope) =>
    scope.next({ ...req, payload: fillEmptyNamespaceDescriptions(req.payload) }),
});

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

  // Azure OpenAI supports WebSocket mode on `wss://<resource>.openai.azure.com/openai/v1/responses`.
  // https://learn.microsoft.com/en-us/azure/foundry/openai/how-to/websockets
  openaiResponses: compose({
    name: `azure:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      azureNormalizeOpenAIResponsesPayloadStage,
      createManageOpenAIResponsesSessionBranch({
        name: `azure:${PROTOCOL_OPS.openaiResponses.slug}:manage-session`,
        resolveRetentionSeconds: ({ model }) =>
          model.options.openaiResponsesStore === 'force-false' ? 0 : AZURE_OPENAI_RESPONSES_RETENTION_SECONDS,
        resolveScopeKey: ({ upstream }) =>
          azureOpenAiV1Url(parseAzureConfigFromSnapshot(upstream).endpoint, '/responses'),
        resolveWebSocketEnabled: () => true,
      }).to({
        ws: compose({
          name: `azure:${PROTOCOL_OPS.openaiResponses.slug}:ws`,
          spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
          request: { ...UPSTREAM_OPENAI_RESPONSES_REQUEST, 'outbound.ws.connectionKey': required },
          response: OPERATION_RESPONSE,
          stages: [
            createSendOpenAIResponsesWebSocketStage({
              name: `azure:${PROTOCOL_OPS.openaiResponses.slug}:send-ws`,
              // Azure OpenAI's Responses WebSocket endpoint silently drops
              // `response.interrupt` frames after deployment binding, so fall
              // back to immediate hard cancellation instead of waiting for an ACK.
              supportsGracefulInterrupt: false,
              build: ({ upstream, model, payload }) => {
                const config = parseAzureConfigFromSnapshot(upstream);
                return {
                  url: toWebSocketUrl(azureOpenAiV1Url(config.endpoint, '/responses')),
                  headers: openAIHeaders(config, 'none'),
                  message: buildOpenAIResponsesWebSocketBody(payload, model.upstreamModelId),
                };
              },
            }),
          ],
        }),
        http: compose({
          name: `azure:${PROTOCOL_OPS.openaiResponses.slug}:http`,
          spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
          request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
          response: OPERATION_RESPONSE,
          stages: [
            buildAzureHttpRequest('openaiResponses', ({ model, payload, action }, config) => {
              const isCompact = action === 'compact';
              return {
                url: azureOpenAiV1Url(config.endpoint, isCompact ? '/responses/compact' : '/responses'),
                method: 'POST',
                headers: openAIHeaders(config),
                body: {
                  kind: 'json',
                  value: isCompact
                    ? { ...toCompactPayloadShape(payload), model: model.upstreamModelId }
                    : { ...payload, stream: true, model: model.upstreamModelId },
                },
              };
            }),
            createDecodeOpenAIResponsesStage(),
            readHttpResponseStage,
            sendHttpStage,
          ],
        }),
      }),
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

  openaiAudioSpeech: compose({
    name: `azure:${PROTOCOL_OPS.openaiAudioSpeech.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioSpeech],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildAzureHttpRequest('openaiAudioSpeech', ({ model, payload }, config) => ({
        // Azure OpenAI v1 exposes POST /openai/v1/audio/speech directly with
        // the deployment id in the JSON `model` field and supports both raw
        // audio and `stream_format: 'sse'`.
        // https://github.com/Azure/azure-rest-api-specs/blob/fd8d35ac5f44a6102549eaa3f9f2a2c3f74b130e/specification/ai-foundry/data-plane/Foundry/src/openai/audio/routes.generated.tsp#L13-L48
        // https://github.com/Azure/azure-rest-api-specs/blob/fd8d35ac5f44a6102549eaa3f9f2a2c3f74b130e/specification/ai-foundry/data-plane/Foundry/src/openai/audio/routes.meta.tsp#L11-L147
        url: azureOpenAiV1Url(config.endpoint, '/audio/speech'),
        method: 'POST',
        headers: openAIHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiAudioSpeech'),
      readBytesStreamHttpResponseStage,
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
