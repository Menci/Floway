import type { OllamaUpstreamConfig } from '../config.ts';
import { parseOllamaConfigFromSnapshot } from './lib/config.ts';
import { ollamaHeaders } from './lib/headers.ts';
import { renameOutputCap } from './lib/output-cap.ts';
import { ollamaArmProbesStage } from './stages/arm-probes.ts';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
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
} from '@floway-dev/upstream';

const prepareOllamaRequest = <Op extends UpstreamOp>(
  op: Op,
  prepare: (input: PrepareRequestInput<Op>, config: OllamaUpstreamConfig) => OutboundHttpRequest,
) =>
  createPrepareRequestStage(op, {
    name: `ollama:${UPSTREAM_OPS[op].slug}:prepare-request`,
    prepare: input => prepare(input, parseOllamaConfigFromSnapshot(input.upstream)),
  });

export const ollamaPipelines = {
  openaiChatCompletions: upstreamOpSpaces.openaiChatCompletions.compose(
    `ollama:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareOllamaRequest('openaiChatCompletions', ({ model, payload }, config) => ({
          url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
          method: 'POST',
          headers: ollamaHeaders(config),
          body: { kind: 'json', value: { ...renameOutputCap(payload), stream: true, model: model.upstreamModelId } },
        })),
        ollamaArmProbesStage,
        createDecodeProtocolResponseStage('openaiChatCompletions'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  openaiResponses: upstreamOpSpaces.openaiResponses.compose(`ollama:${UPSTREAM_OPS.openaiResponses.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareOllamaRequest('openaiResponses', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/responses'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('openaiResponses'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponsesCompact: upstreamOpSpaces.openaiResponsesCompact.compose(
    `ollama:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareOllamaRequest('openaiResponsesCompact', ({ model, payload }, config) => ({
          url: joinBaseAndPath(config.baseUrl, '/v1/responses/compact'),
          method: 'POST',
          headers: ollamaHeaders(config),
          body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
        })),
        ollamaArmProbesStage,
        createDecodeProtocolResponseStage('openaiResponsesCompact'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  anthropicMessages: upstreamOpSpaces.anthropicMessages.compose(`ollama:${UPSTREAM_OPS.anthropicMessages.slug}`, {
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareOllamaRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStages.anthropicMessages,
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Token counting leaves usage windows and account quota untouched, so its
  // pipeline omits active probe arming.
  anthropicMessagesCountTokens: upstreamOpSpaces.anthropicMessagesCountTokens.compose(
    `ollama:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    {
      request: UPSTREAM_ANTHROPIC_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareOllamaRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => ({
          url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
          method: 'POST',
          headers: ollamaHeaders(config),
          body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
        })),
        attachAnthropicBetaHeaderStages.anthropicMessagesCountTokens,
        createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  openaiCompletions: upstreamOpSpaces.openaiCompletions.compose(`ollama:${UPSTREAM_OPS.openaiCompletions.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareOllamaRequest('openaiCompletions', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('openaiCompletions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiEmbeddings: upstreamOpSpaces.openaiEmbeddings.compose(`ollama:${UPSTREAM_OPS.openaiEmbeddings.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareOllamaRequest('openaiEmbeddings', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: upstreamOpSpaces.openaiAudioTranscriptions.compose(
    `ollama:${UPSTREAM_OPS.openaiAudioTranscriptions.slug}`,
    {
      request: UPSTREAM_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        prepareOllamaRequest('openaiAudioTranscriptions', ({ model, payload }, config) => ({
          url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
          method: 'POST',
          headers: ollamaHeaders(config, { json: false }),
          body: serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId),
        })),
        ollamaArmProbesStage,
        createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
        readHttpResponseStage,
        sendHttpStage,
      ],
    },
  ),

  decision: upstreamOpSpaces.decision.compose(`ollama:${UPSTREAM_OPS.decision.slug}`, {
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      prepareOllamaRequest('decision', ({ model, payload }, config) => {
        const target = model.decisionTarget;
        if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
        const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: ollamaHeaders(config),
          body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
