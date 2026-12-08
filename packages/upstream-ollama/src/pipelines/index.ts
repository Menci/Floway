import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../config.ts';
import { renameOutputCapStage } from './chat/openai-chat-completions/stages/rename-output-cap.ts';
import { armOllamaProbesStage } from './common/stages/arm-probes.ts';
import {
  createBuildOllamaHttpRequestStage,
  type BuildOllamaHttpRequestFn,
} from './common/stages/build-http-request.ts';
import {
  secret,
  type HttpHeaders,
  type Step,
} from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  decodeProtocolResponseStages,
  joinBaseAndPath,
  readHttpResponseStage,
  sendHttpStage,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_REQUEST,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpaces,
  type UpstreamOp,
  type UpstreamOpSpace,
  type UpstreamPipeline,
  type UpstreamPipelineMap,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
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

const composeOllamaPipeline = <Op extends UpstreamOp>(
  op: Op,
  build: BuildOllamaHttpRequestFn<Op>,
  before: readonly Step<UpstreamRequest<Op>, UpstreamResponse<Op>, UpstreamServices>[] = [],
): UpstreamPipeline<Op, UpstreamServices> => {
  const space = upstreamOpSpaces[op] as UpstreamOpSpace<Op>;
  return space.compose(`ollama:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_PIPELINE_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      ...before,
      createBuildOllamaHttpRequestStage(op, build),
      decodeProtocolResponseStages[op],
      readHttpResponseStage,
      sendHttpStage,
    ],
  });
};

export const ollamaPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeOllamaPipeline(
    'openaiChatCompletions',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      };
    },
    [armOllamaProbesStage, renameOutputCapStage],
  ),

  openaiResponses: composeOllamaPipeline(
    'openaiResponses',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/responses'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
      };
    },
    [armOllamaProbesStage],
  ),

  openaiResponsesCompact: composeOllamaPipeline(
    'openaiResponsesCompact',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/responses/compact'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
      };
    },
    [armOllamaProbesStage],
  ),

  anthropicMessages: composeOllamaPipeline(
    'anthropicMessages',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
        body: { kind: 'json', value: { ...payload.body, stream: true, model: model.upstreamModelId } },
      };
    },
    [armOllamaProbesStage],
  ),

  // Token counting consumes neither usage windows nor account quota, so it omits
  // active probe arming and omits usageModelKey.
  anthropicMessagesCountTokens: composeOllamaPipeline(
    'anthropicMessagesCountTokens',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
        body: { kind: 'json', value: { ...payload.body, model: model.upstreamModelId } },
      };
    },
  ),

  openaiCompletions: composeOllamaPipeline(
    'openaiCompletions',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
    [armOllamaProbesStage],
  ),

  openaiEmbeddings: composeOllamaPipeline(
    'openaiEmbeddings',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
      };
    },
    [armOllamaProbesStage],
  ),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: composeOllamaPipeline(
    'openaiAudioTranscriptions',
    ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId),
      };
    },
    [armOllamaProbesStage],
  ),

  decision: composeOllamaPipeline(
    'decision',
    ({ upstream, model, payload }) => {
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
  ),
};
