import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../config.ts';
import { renameOutputCapStage } from './chat/openai-chat-completions/stages/rename-output-cap.ts';
import { armOllamaProbesStage } from './common/stages/arm-probes.ts';
import {
  secret,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  joinBaseAndPath,
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  type UpstreamPipelineMap,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

const configFromSnapshot = (upstream: UpstreamSnapshot): OllamaUpstreamConfig => {
  if (upstream.kind !== 'ollama') throw new Error(`Expected ollama upstream record, got ${upstream.kind}`);
  return parseOllamaUpstreamConfig(upstream.config);
};

export const ollamaHeaders = (
  config: OllamaUpstreamConfig,
  options: {
    readonly anthropicBeta?: readonly string[];
  } = {},
): HttpHeaders => [
  ...(config.apiKey !== undefined ? [['Authorization', secret(`Bearer ${config.apiKey}`)] as [string, ReturnType<typeof secret<string>>]] : []),
  ['Content-Type', 'application/json'],
  ...(options.anthropicBeta !== undefined && options.anthropicBeta.length > 0
    ? [['anthropic-beta', options.anthropicBeta.join(',')] as [string, string]]
    : []),
];

export const ollamaPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeUpstreamPipeline({
    op: 'openaiChatCompletions',
    name: 'ollama:openai-chat-completions',
    before: [armOllamaProbesStage, renameOutputCapStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      };
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'ollama:openai-responses',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/responses'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      };
    },
  }),

  openaiResponsesCompact: composeUpstreamPipeline({
    op: 'openaiResponsesCompact',
    name: 'ollama:openai-responses-compact',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/responses/compact'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
      };
    },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'ollama:anthropic-messages',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
        body: { kind: 'json', value: { ...payload.body, stream: true, model: model.upstreamModelId } },
      };
    },
  }),

  // Token counting consumes neither usage windows nor account quota, so it omits
  // active probe arming and omits usageModelKey.
  anthropicMessagesCountTokens: composeUpstreamPipeline({
    op: 'anthropicMessagesCountTokens',
    name: 'ollama:anthropic-messages-count-tokens',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
        body: { kind: 'json', value: { ...payload.body, model: model.upstreamModelId } },
      };
    },
  }),

  openaiCompletions: composeUpstreamPipeline({
    op: 'openaiCompletions',
    name: 'ollama:openai-completions',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
  }),

  openaiEmbeddings: composeUpstreamPipeline({
    op: 'openaiEmbeddings',
    name: 'ollama:openai-embeddings',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
  }),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: composeUpstreamPipeline({
    op: 'openaiAudioTranscriptions',
    name: 'ollama:openai-audio-transcriptions',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId),
      };
    },
  }),

  decision: composeUpstreamPipeline({
    op: 'decision',
    name: 'ollama:decision',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const path = target.path ?? DEFAULT_DECISION_PATHS[target.protocol];
      return {
        url: joinBaseAndPath(config.baseUrl, path),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: serializeDecisionRequest(target.protocol, model.upstreamModelId, payload) },
      };
    },
  }),
};
