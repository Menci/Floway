import { assertOllamaUpstreamRecord } from '../config.ts';
import { ollamaUrl } from '../fetch.ts';
import { ollamaOpenAIChatCompletionsPipeline } from './chat/openai-chat-completions/pipeline.ts';
import { ollamaRequestHeaders } from './common/lib/headers.ts';
import { ollamaActiveProbesStage } from './common/stages/active-probes.ts';
import { DEFAULT_DECISION_PATHS, serializeDecisionRequest } from '@floway-dev/protocols/decision';
import { toCompactPayloadShape } from '@floway-dev/protocols/openai-responses';
import {
  composeUpstreamPipeline,
  createHeaderFilterStage,
  createUpstreamDialStage,
  defaultParseResponseConfig,
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  httpTerminal,
  serializeModelFieldOpenAIAudioTranscriptionBody,
  upstreamEntrySlots,
  upstreamExitSlots,
  upstreamOperationFacts,
  type PrepareUpstreamRequest,
  type UpstreamOperation,
  type UpstreamPipeline,
  type UpstreamPipelines,
} from '@floway-dev/upstream';

const composeOllamaProbedPipeline = <Op extends UpstreamOperation>(
  op: Op,
  prepare: PrepareUpstreamRequest<Op>,
): UpstreamPipeline<Op> => {
  const space = upstreamOperationFacts<Op>();
  return space.compose(`ollama:${op}`, {
    entry: upstreamEntrySlots<Op>(),
    exit: upstreamExitSlots<Op>(),
    stages: [
      createHeaderFilterStage([], `ollama:${op}:headers`),
      ollamaActiveProbesStage,
      createUpstreamDialStage<Op>({
        name: `ollama:${op}:dial`,
        prepare,
        parse: defaultParseResponseConfig(op),
      }),
    ],
    ending: httpTerminal,
  });
};

export const ollamaPipelines: UpstreamPipelines = {
  openaiChatCompletions: ollamaOpenAIChatCompletionsPipeline,

  openaiResponses: composeOllamaProbedPipeline('openaiResponses', ({ upstream, model, payload }) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: ollamaUrl(config, '/v1/responses'),
        headers: ollamaRequestHeaders(config, 'application/json'),
        body: encodeJsonBody({ ...payload, stream: true, model: model.upstreamModelId }),
      },
    };
  }),

  openaiResponsesCompact: composeOllamaProbedPipeline('openaiResponsesCompact', ({ upstream, model, payload }) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: ollamaUrl(config, '/v1/responses/compact'),
        headers: ollamaRequestHeaders(config, 'application/json'),
        body: encodeJsonBody({ ...toCompactPayloadShape(payload), model: model.upstreamModelId }),
      },
    };
  }),

  anthropicMessages: composeOllamaProbedPipeline('anthropicMessages', ({ upstream, model, payload }) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: ollamaUrl(config, '/v1/messages'),
        headers: headersForAnthropicMessagesCall(ollamaRequestHeaders(config, 'application/json'), payload.anthropicBeta),
        body: encodeJsonBody({ ...payload.body, stream: true, model: model.upstreamModelId }),
      },
    };
  }),

  // Token counting consumes neither usage windows nor account identity, so it arms no probes.
  anthropicMessagesCountTokens: composeUpstreamPipeline({
    name: 'ollama:anthropicMessagesCountTokens',
    op: 'anthropicMessagesCountTokens',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertOllamaUpstreamRecord(upstream);
      return {
        ok: true,
        value: {
          url: ollamaUrl(config, '/v1/messages/count_tokens'),
          headers: headersForAnthropicMessagesCall(ollamaRequestHeaders(config, 'application/json'), payload.anthropicBeta),
          body: encodeJsonBody({ ...payload.body, model: model.upstreamModelId }),
        },
      };
    },
  }),

  openaiCompletions: composeOllamaProbedPipeline('openaiCompletions', ({ upstream, model, payload }) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: ollamaUrl(config, '/v1/completions'),
        headers: ollamaRequestHeaders(config, 'application/json'),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      },
    };
  }),

  openaiEmbeddings: composeOllamaProbedPipeline('openaiEmbeddings', ({ upstream, model, payload }) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    return {
      ok: true,
      value: {
        url: ollamaUrl(config, '/v1/embeddings'),
        headers: ollamaRequestHeaders(config, 'application/json'),
        body: encodeJsonBody({ ...payload, model: model.upstreamModelId }),
      },
    };
  }),

  // Stock Ollama mounts this OpenAI-compatible route, parses its multipart body,
  // and adapts the audio into an internal chat request.
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/server/routes.go#L1916-L1922
  // https://github.com/ollama/ollama/blob/573386c35eac76124ffce571f4b0fefa0a7fe13c/middleware/openai.go#L682-L789
  openaiAudioTranscriptions: composeOllamaProbedPipeline('openaiAudioTranscriptions', ({ upstream, model, payload }) => {
    const { config } = assertOllamaUpstreamRecord(upstream);
    const encoded = serializeModelFieldOpenAIAudioTranscriptionBody(payload, model.upstreamModelId);
    return {
      ok: true,
      value: {
        url: ollamaUrl(config, '/v1/audio/transcriptions'),
        headers: ollamaRequestHeaders(config, encoded.contentType),
        body: encoded.body,
      },
    };
  }),

  decision: composeUpstreamPipeline({
    name: 'ollama:decision',
    op: 'decision',
    allowlist: [],
    prepare: ({ upstream, model, payload }) => {
      const { config } = assertOllamaUpstreamRecord(upstream);
      const target = model.decisionTarget;
      if (target === undefined) throw new Error(`Decision model ${model.id} has no outbound target`);
      const body = serializeDecisionRequest(target.protocol, model.upstreamModelId, payload);
      return {
        ok: true,
        value: {
          url: ollamaUrl(config, target.path ?? DEFAULT_DECISION_PATHS[target.protocol]),
          headers: ollamaRequestHeaders(config, 'application/json'),
          body: encodeJsonBody(body),
        },
      };
    },
  }),
};
