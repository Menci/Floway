import { parseOllamaConfigFromSnapshot, type OllamaUpstreamConfig } from '../config.ts';
import { ollamaArmProbesStage } from './stages/arm-probes.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { compose, secret, type HttpHeaderEntry, type HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import { DEFAULT_DECISION_PATHS } from '@floway-dev/protocols/decision';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import { serializeDecisionRequest } from '@floway-dev/translate/decision';
import {
  attachAnthropicBetaHeaderStage,
  createBuildHttpRequestStage,
  createDecodeOpenAIResponsesStage,
  createDecodeProtocolResponseStage,
  joinBaseAndPath,
  OPERATION_RESPONSE,
  PROTOCOL_OPS,
  protocolOpSpaces,
  readBytesStreamHttpResponseStage,
  readHttpResponseStage,
  requireDecisionTarget,
  sendHttpStage,
  UPSTREAM_ANTHROPIC_REQUEST,
  UPSTREAM_OPENAI_RESPONSES_REQUEST,
  UPSTREAM_REQUEST,
  upstreamSpace,
  type BuildHttpRequestInput,
  type OutboundHttpRequest,
  type ProtocolOp,
  type UpstreamPipelineMap,
} from '@floway-dev/upstream';

const ollamaHeaders = (
  config: OllamaUpstreamConfig,
  bodyKind: HttpRequestBody['kind'] = 'json',
): HttpHeaders => {
  const headers: HttpHeaderEntry[] = [];
  if (config.apiKey !== undefined) {
    headers.push(['authorization', secret(`Bearer ${config.apiKey}`)]);
  }
  if (bodyKind === 'json') {
    headers.push(['content-type', 'application/json']);
  }
  return headers;
};

// Ollama's Chat Completions shim reads the output cap from `max_tokens` alone
// and drops `max_completion_tokens` on decode. Rename copy-on-write whenever
// only the modern spelling is set, preserving explicit `max_tokens` (including
// `null`) untouched.
// https://github.com/ollama/ollama/blob/9a4b136efefecb51b428d22e79b0f3d15769a1f8/openai/openai.go#L110-L125
// https://github.com/ollama/ollama/blob/9a4b136efefecb51b428d22e79b0f3d15769a1f8/openai/openai.go#L753-L755
const renameOutputCap = (
  payload: OpenAIChatCompletionsPayloadEx<TextValue>,
): OpenAIChatCompletionsPayloadEx<TextValue> => {
  const cap = payload.max_completion_tokens;
  if (cap !== undefined && payload.max_tokens === undefined) {
    const { max_completion_tokens: _modern, ...rest } = payload;
    return { ...rest, max_tokens: cap };
  }
  return payload;
};

const buildOllamaHttpRequest = <Op extends ProtocolOp>(
  op: Op,
  build: (input: BuildHttpRequestInput<Op>, config: OllamaUpstreamConfig) => OutboundHttpRequest,
) =>
  createBuildHttpRequestStage(op, {
    name: `ollama:${PROTOCOL_OPS[op].slug}:build-http-request`,
    build: input => build(input, parseOllamaConfigFromSnapshot(input.upstream)),
  });

export const ollamaPipelines = {
  openaiChatCompletions: compose({
    name: `ollama:${PROTOCOL_OPS.openaiChatCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiChatCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiChatCompletions', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...renameOutputCap(payload), stream: true, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiChatCompletions'),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiResponses: compose({
    name: `ollama:${PROTOCOL_OPS.openaiResponses.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiResponses],
    request: UPSTREAM_OPENAI_RESPONSES_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiResponses', ({ model, payload, action }, config) => {
        const isCompact = action === 'compact';
        return {
          url: joinBaseAndPath(config.baseUrl, isCompact ? '/v1/responses/compact' : '/v1/responses'),
          method: 'POST',
          headers: ollamaHeaders(config),
          body: {
            kind: 'json',
            value: isCompact
              ? { ...toCompactPayloadShape(payload), model: model.upstreamModelId }
              : { ...payload, stream: true, model: model.upstreamModelId },
          },
        };
      }),
      createDecodeOpenAIResponsesStage(),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  anthropicMessages: compose({
    name: `ollama:${PROTOCOL_OPS.anthropicMessages.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessages],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('anthropicMessages', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      })),
      attachAnthropicBetaHeaderStage,
      createDecodeProtocolResponseStage('anthropicMessages'),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Token counting leaves usage windows and account quota untouched, so its
  // pipeline omits active probe arming.
  anthropicMessagesCountTokens: compose({
    name: `ollama:${PROTOCOL_OPS.anthropicMessagesCountTokens.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.anthropicMessagesCountTokens],
    request: UPSTREAM_ANTHROPIC_REQUEST,
    response: OPERATION_RESPONSE,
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
    name: `ollama:${PROTOCOL_OPS.openaiCompletions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiCompletions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiCompletions', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiCompletions'),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  openaiEmbeddings: compose({
    name: `ollama:${PROTOCOL_OPS.openaiEmbeddings.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiEmbeddings],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiEmbeddings', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiEmbeddings'),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Stock Ollama mounts POST /v1/audio/speech for models declaring
  // `model.CapabilitySpeech`, streaming audio bytes directly.
  // https://github.com/ollama/ollama/blob/16d307bab08134bb7c56d7b13aee7c225b4172b7/server/routes.go#L2518-L2521
  // https://github.com/ollama/ollama/blob/16d307bab08134bb7c56d7b13aee7c225b4172b7/server/speech.go#L27-L120
  openaiAudioSpeech: compose({
    name: `ollama:${PROTOCOL_OPS.openaiAudioSpeech.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioSpeech],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('openaiAudioSpeech', ({ model, payload }, config) => ({
        url: joinBaseAndPath(config.baseUrl, '/v1/audio/speech'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      })),
      createDecodeProtocolResponseStage('openaiAudioSpeech'),
      ollamaArmProbesStage,
      readBytesStreamHttpResponseStage,
      sendHttpStage,
    ],
  }),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: compose({
    name: `ollama:${PROTOCOL_OPS.openaiAudioTranscriptions.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.openaiAudioTranscriptions],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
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
      createDecodeProtocolResponseStage('openaiAudioTranscriptions'),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),

  decision: compose({
    name: `ollama:${PROTOCOL_OPS.decision.slug}`,
    spaces: [upstreamSpace, protocolOpSpaces.decision],
    request: UPSTREAM_REQUEST,
    response: OPERATION_RESPONSE,
    stages: [
      buildOllamaHttpRequest('decision', ({ model, payload }, config) => {
        const decisionTarget = requireDecisionTarget(model);
        const path = decisionTarget.path ?? DEFAULT_DECISION_PATHS[decisionTarget.protocol];
        return {
          url: joinBaseAndPath(config.baseUrl, path),
          method: 'POST',
          headers: ollamaHeaders(config),
          body: { kind: 'json', value: serializeDecisionRequest(decisionTarget.protocol, model.upstreamModelId, payload) },
        };
      }),
      createDecodeProtocolResponseStage('decision'),
      ollamaArmProbesStage,
      readHttpResponseStage,
      sendHttpStage,
    ],
  }),
} satisfies UpstreamPipelineMap;
