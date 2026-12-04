import { isOllamaAccountProbeDue, refreshOllamaAccount } from '../account-probe.ts';
import { parseOllamaUpstreamConfig, type OllamaUpstreamConfig } from '../config.ts';
import { readOllamaUpstreamState } from '../state.ts';
import { isOllamaUsageEnabled, isOllamaUsageProbeDue, refreshOllamaUsageProbe } from '../usage-probe.ts';
import { renameOutputCapStage } from './chat/openai-chat-completions/rename-output-cap.ts';
import {
  required,
  secret,
  type HttpHeaders,
  type WorkerScope,
} from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { decodeOpenAIAudioTranscriptionsStream } from '@floway-dev/protocols/openai-audio';
import { decodeOpenAIChatCompletionsStream } from '@floway-dev/protocols/openai-chat-completions';
import { decodeOpenAICompletionsStream } from '@floway-dev/protocols/openai-completions';
import { decodeOpenAIResponsesStream, toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  encodeJsonBody,
  joinBaseAndPath,
  serializeModelFieldOpenAIAudioTranscriptionRequest,
  upstreamBaseFacts,
  type UpstreamPipelineMap,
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
    readonly contentType?: string;
    readonly anthropicBeta?: readonly string[];
  } = {},
): HttpHeaders => [
  ...(config.apiKey !== undefined ? [['Authorization', secret(`Bearer ${config.apiKey}`)] as [string, ReturnType<typeof secret<string>>]] : []),
  ['Content-Type', options.contentType ?? 'application/json'],
  ...(options.anthropicBeta !== undefined && options.anthropicBeta.length > 0
    ? [['anthropic-beta', options.anthropicBeta.join(',')] as [string, string]]
    : []),
];

const runOllamaActiveProbes = async (
  upstream: UpstreamSnapshot,
  config: OllamaUpstreamConfig,
  workerScope: WorkerScope<UpstreamServices>,
): Promise<void> => {
  const row = await workerScope.services.repo.upstreams.getById(upstream.id);
  if (row === null) return;
  const state = readOllamaUpstreamState(row.state);
  const now = Date.now();
  const tasks: Promise<void>[] = [];
  const fetcher = workerScope.services.fetcher(upstream);

  if (isOllamaUsageProbeDue(state, now)) {
    tasks.push(
      refreshOllamaUsageProbe(upstream.id, config, fetcher, workerScope.services.repo)
        .then(() => undefined)
        .catch((error: unknown) => {
          workerScope.services.log.warn(`Failed to refresh Ollama usage for ${upstream.id}`, { error });
        }),
    );
  }
  if (isOllamaAccountProbeDue(state, now)) {
    tasks.push(
      refreshOllamaAccount(upstream.id, config, fetcher, workerScope.services.repo)
        .then(() => undefined)
        .catch((error: unknown) => {
          workerScope.services.log.warn(`Failed to refresh Ollama account for ${upstream.id}`, { error });
        }),
    );
  }
  if (tasks.length > 0) await Promise.all(tasks);
};

// Cloud inference arms a paired usage/balance refresh (1m debounce) and account
// identity probe (24h debounce) via detached work once an HTTP response lands —
// including rate-limited responses so balances explaining the refusal surface.
const armOllamaProbesStage = upstreamBaseFacts.defineStage({
  name: 'ollama:arm-probes',
  through: {
    request: {
      needs: { upstream: required },
    },
    response: {
      needs: { http: required },
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    if (answer.http !== null) {
      const config = configFromSnapshot(facts.upstream);
      if (isOllamaUsageEnabled(config)) {
        const upstream = facts.upstream;
        scope.detach(async workerScope => {
          await runOllamaActiveProbes(upstream, config, workerScope);
        });
      }
    }
    return answer;
  },
});

export const ollamaPipelines: UpstreamPipelineMap = {
  openaiChatCompletions: composeUpstreamPipeline({
    op: 'openaiChatCompletions',
    name: 'ollama:openaiChatCompletions',
    before: [armOllamaProbesStage, renameOutputCapStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/chat/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal, { payload }) =>
        decodeOpenAIChatCompletionsStream(bytes, { signal, expectedChoices: payload.n ?? 1 }),
    },
  }),

  openaiResponses: composeUpstreamPipeline({
    op: 'openaiResponses',
    name: 'ollama:openaiResponses',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/responses'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeOpenAIResponsesStream(bytes, { signal }),
    },
  }),

  openaiResponsesCompact: composeUpstreamPipeline({
    op: 'openaiResponsesCompact',
    name: 'ollama:openaiResponsesCompact',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/responses/compact'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: encodeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  anthropicMessages: composeUpstreamPipeline({
    op: 'anthropicMessages',
    name: 'ollama:anthropicMessages',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/messages'),
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
        body: encodeJsonBody({ ...payload.body, stream: true, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream',
      decode: (bytes, signal) => decodeAnthropicMessagesStream(bytes, { signal }),
    },
  }),

  // Token counting consumes neither usage windows nor account quota, so it omits
  // active probe arming and omits usageModelKey.
  anthropicMessagesCountTokens: composeUpstreamPipeline({
    op: 'anthropicMessagesCountTokens',
    name: 'ollama:anthropicMessagesCountTokens',
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/messages/count_tokens'),
        method: 'POST',
        headers: ollamaHeaders(config, { anthropicBeta: payload.anthropicBeta }),
        body: encodeJsonBody({ ...payload.body, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  openaiCompletions: composeUpstreamPipeline({
    op: 'openaiCompletions',
    name: 'ollama:openaiCompletions',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/completions'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: {
      mode: 'stream-or-json',
      decode: (bytes, signal) => decodeOpenAICompletionsStream(bytes, { signal }),
    },
  }),

  openaiEmbeddings: composeUpstreamPipeline({
    op: 'openaiEmbeddings',
    name: 'ollama:openaiEmbeddings',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/embeddings'),
        method: 'POST',
        headers: ollamaHeaders(config),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      };
    },
    response: { mode: 'json' },
  }),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: composeUpstreamPipeline({
    op: 'openaiAudioTranscriptions',
    name: 'ollama:openaiAudioTranscriptions',
    before: [armOllamaProbesStage],
    prepare: ({ upstream, model, payload }) => {
      const config = configFromSnapshot(upstream);
      const serialized = serializeModelFieldOpenAIAudioTranscriptionRequest(payload, model.upstreamModelId);
      return {
        url: joinBaseAndPath(config.baseUrl, '/v1/audio/transcriptions'),
        method: 'POST',
        headers: ollamaHeaders(config, { contentType: serialized.contentType }),
        body: serialized.body,
      };
    },
    response: {
      mode: 'stream-or-bytes',
      decode: (bytes, signal) => decodeOpenAIAudioTranscriptionsStream(bytes, { signal }),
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
        body: encodeJsonBody(serializeDecisionRequest(target.protocol, model.upstreamModelId, payload)),
      };
    },
    response: { mode: 'bytes' },
  }),
};
