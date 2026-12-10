import type { OllamaUpstreamConfig } from '../config.ts';
import { parseOllamaConfigFromSnapshot } from './lib/config.ts';
import { ollamaHeaders } from './lib/headers.ts';
import { renameOutputCap } from './lib/output-cap.ts';
import { ollamaArmProbesStage } from './stages/arm-probes.ts';
import { compose } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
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

const buildOllamaHttpRequest = <Op extends UpstreamOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: OllamaUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `ollama:${UPSTREAM_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseOllamaConfigFromSnapshot(input.upstream)),
  });

export const ollamaPipelines = {
  openaiChatCompletions: compose({
    name: `ollama:${UPSTREAM_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiChatCompletions', ({ model, payload }, config) => ({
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
  }),

  openaiResponses: compose({
    name: `ollama:${UPSTREAM_OPS.openaiResponses.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiResponses', ({ model, payload }, config) => ({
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

  openaiResponsesCompact: compose({
    name: `ollama:${UPSTREAM_OPS.openaiResponsesCompact.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiResponsesCompact],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiResponsesCompact', ({ model, payload }, config) => ({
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
  }),

  anthropicMessages: compose({
    name: `ollama:${UPSTREAM_OPS.anthropicMessages.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Token counting leaves usage windows and account quota untouched, so its
  // pipeline omits active probe arming.
  anthropicMessagesCountTokens: compose({
    name: `ollama:${UPSTREAM_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('anthropicMessagesCountTokens', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessagesCountTokens'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiCompletions: compose({
    name: `ollama:${UPSTREAM_OPS.openaiCompletions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiCompletions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiCompletions', ({ model, payload }, config) => ({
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

  openaiEmbeddings: compose({
    name: `ollama:${UPSTREAM_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiEmbeddings],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiEmbeddings', ({ model, payload }, config) => ({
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
  openaiAudioTranscriptions: compose({
    name: `ollama:${UPSTREAM_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiAudioTranscriptions', ({ model, payload }, config) => {
        const body = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
        return {
          url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
          method: 'POST',
          headers: ollamaHeaders(config, body.kind),
          body,
        };
      }),
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `ollama:${UPSTREAM_OPS.decision.slug}`,
    spaces: [upstreamBaseSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      buildOllamaHttpRequest('decision', ({ model, payload }, config) => {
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
      ollamaArmProbesStage,
      createDecodeProtocolResponseStage('decision'),
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
