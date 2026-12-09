import type { OllamaUpstreamConfig } from '../config.ts';
import { renameOutputCapStage } from './chat/openai-chat-completions/stages/rename-output-cap.ts';
import { armOllamaProbesStage } from './common/stages/arm-probes.ts';
import { parseOllamaConfigStage } from './common/stages/parse-config.ts';
import {
  ollamaOpSpace,
  type OllamaExtraRequest,
  type OllamaOp,
  type OllamaOpRequest,
} from './space.ts';
import {
  required,
  secret,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  createBuildHttpRequestStage,
  decodeProtocolResponseStage,
  joinBaseAndPath,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  type BuiltUpstreamHttpRequest,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamPipelineRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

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

const composeOllamaPipeline = <Op extends OllamaOp>(
  op: Op,
  build: (req: UpstreamPipelineRequest<Op> & OllamaExtraRequest) => BuiltUpstreamHttpRequest,
  before: readonly Step<OllamaOpRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[] = [],
): UpstreamPipeline<Op, UpstreamServices> =>
  ollamaOpSpace(op).compose(`ollama:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      parseOllamaConfigStage,
      ...before,
      createBuildHttpRequestStage(op, build, {
        name: `ollama:${UPSTREAM_OP_SLUG[op]}:build-http-request`,
        space: ollamaOpSpace(op),
        needs: { 'ollama.config': required },
        consumes: ['ollama.config'],
      }),
      decodeProtocolResponseStage(op),
      readHttpResponseStage,
      sendHttpStage,
    ],
  });

export const ollamaPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeOllamaPipeline(
    'openaiChatCompletions',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
    [armOllamaProbesStage, renameOutputCapStage],
  ),

  openaiResponses: composeOllamaPipeline(
    'openaiResponses',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/responses'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
    [armOllamaProbesStage],
  ),

  openaiResponsesCompact: composeOllamaPipeline(
    'openaiResponsesCompact',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/responses/compact'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
    }),
    [armOllamaProbesStage],
  ),

  anthropicMessages: composeOllamaPipeline(
    'anthropicMessages',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
      method: 'POST',
      headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
      body: { kind: 'json', value: { ...payload.body, stream: true, model: model.upstreamModelId } },
    }),
    [armOllamaProbesStage],
  ),

  // Token counting consumes neither usage windows nor account quota, so it omits
  // active probe arming and omits usageModelKey.
  anthropicMessagesCountTokens: composeOllamaPipeline(
    'anthropicMessagesCountTokens',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
      method: 'POST',
      headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
      body: { kind: 'json', value: { ...payload.body, model: model.upstreamModelId } },
    }),
  ),

  openaiCompletions: composeOllamaPipeline(
    'openaiCompletions',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
    [armOllamaProbesStage],
  ),

  openaiEmbeddings: composeOllamaPipeline(
    'openaiEmbeddings',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
    [armOllamaProbesStage],
  ),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: composeOllamaPipeline(
    'openaiAudioTranscriptions',
    ({ 'ollama.config': config, model, payload }) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId),
    }),
    [armOllamaProbesStage],
  ),

  decision: composeOllamaPipeline(
    'decision',
    ({ 'ollama.config': config, model, payload }) => {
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
  ),
};
