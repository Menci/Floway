import type { OllamaUpstreamConfig } from '../config.ts';
import { ollamaHeaders } from './lib/headers.ts';
import { renameOutputCap } from './lib/output-cap.ts';
import {
  createOllamaAnthropicDispatchRequestStage,
  createOllamaDispatchRequestStage,
  type OllamaAnthropicOp,
  type OllamaAnthropicRequest,
  type OllamaStandardOp,
  type PreparedOllamaHttpRequest,
} from './stages/dispatch-request.ts';
import { defineSpace, type PickSpec } from '@floway-dev/pipeline';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { serializeModelFieldOpenAIAudioTranscriptionRequest } from '@floway-dev/protocols/openai-audio';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  createDecodeProtocolResponseStage,
  createReadHttpResponseStage,
  createSendHttpStage,
  joinBaseAndPath,
  UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
  UPSTREAM_CLOSED_REQUEST,
  UPSTREAM_OP_SLUG,
  UPSTREAM_PIPELINE_RESPONSE,
  upstreamOpSpace,
  type UpstreamOpBaseRequest,
  type UpstreamPipelineMap,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

const composeOllamaPipeline = <Op extends OllamaStandardOp>(
  op: Op,
  build: (
    req: PickSpec<UpstreamOpBaseRequest<Op>, typeof UPSTREAM_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => PreparedOllamaHttpRequest,
  billable = true,
) =>
  upstreamOpSpace(op).compose(`ollama:${UPSTREAM_OP_SLUG[op]}`, {
    request: UPSTREAM_CLOSED_REQUEST,
    response: UPSTREAM_PIPELINE_RESPONSE,
    stages: [
      createOllamaDispatchRequestStage(op, build, billable),
      createDecodeProtocolResponseStage(op),
      createReadHttpResponseStage(),
      createSendHttpStage(),
    ],
  });

const composeOllamaAnthropicPipeline = <Op extends OllamaAnthropicOp>(
  op: Op,
  build: (
    req: PickSpec<OllamaAnthropicRequest<Op>, typeof UPSTREAM_ANTHROPIC_CLOSED_REQUEST>,
    config: OllamaUpstreamConfig,
  ) => PreparedOllamaHttpRequest,
  billable: boolean,
) =>
  defineSpace<OllamaAnthropicRequest<Op>, UpstreamResponse<Op>, UpstreamServices>().compose(
    `ollama:${UPSTREAM_OP_SLUG[op]}`,
    {
      request: UPSTREAM_ANTHROPIC_CLOSED_REQUEST,
      response: UPSTREAM_PIPELINE_RESPONSE,
      stages: [
        createOllamaAnthropicDispatchRequestStage(op, build, billable),
        createDecodeProtocolResponseStage(op),
        createReadHttpResponseStage(),
        createSendHttpStage(),
      ],
    },
  );

export const ollamaPipelines = {
  openaiChatCompletions: composeOllamaPipeline(
    'openaiChatCompletions',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...renameOutputCap(payload), stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponses: composeOllamaPipeline(
    'openaiResponses',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/responses'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
  ),

  openaiResponsesCompact: composeOllamaPipeline(
    'openaiResponsesCompact',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/responses/compact'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...toCompactPayloadShape(payload), model: model.upstreamModelId } },
    }),
  ),

  anthropicMessages: composeOllamaAnthropicPipeline(
    'anthropicMessages',
    ({ model, payload, anthropicBeta }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
      method: 'POST',
      headers: ollamaHeaders(config, { anthropicBeta }),
      body: { kind: 'json', value: { ...payload, stream: true, model: model.upstreamModelId } },
    }),
    true,
  ),

  // Token counting consumes neither usage windows nor account quota, so it
  // omits active probe arming.
  anthropicMessagesCountTokens: composeOllamaAnthropicPipeline(
    'anthropicMessagesCountTokens',
    ({ model, payload, anthropicBeta }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
      method: 'POST',
      headers: ollamaHeaders(config, { anthropicBeta }),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
    false,
  ),

  openaiCompletions: composeOllamaPipeline(
    'openaiCompletions',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  openaiEmbeddings: composeOllamaPipeline(
    'openaiEmbeddings',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
      method: 'POST',
      headers: ollamaHeaders(config),
      body: { kind: 'json', value: { ...payload, model: model.upstreamModelId } },
    }),
  ),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: composeOllamaPipeline(
    'openaiAudioTranscriptions',
    ({ model, payload }, config) => ({
      url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
      method: 'POST',
      headers: ollamaHeaders(config, { json: false }),
      body: serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId),
    }),
  ),

  decision: composeOllamaPipeline(
    'decision',
    ({ model, payload }, config) => {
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
    false,
  ),
} satisfies UpstreamPipelineMap;
