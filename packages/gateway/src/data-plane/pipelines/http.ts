import { createAnthropicMessagesBody } from './chat/anthropic-messages/body.ts';
import { createAnthropicMessagesEgress } from './chat/anthropic-messages/egress.ts';
import { createAnthropicMessagesHttp } from './chat/anthropic-messages/http.ts';
import { createAnthropicMessagesCountTokensHttpPipeline } from './chat/anthropic-messages-count-tokens/http.ts';
import { createGeminiGenerateContentBody } from './chat/gemini-generate-content/body.ts';
import { createGeminiGenerateContentEgress } from './chat/gemini-generate-content/egress.ts';
import { createGeminiGenerateContentHttp } from './chat/gemini-generate-content/http.ts';
import { createGeminiGenerateContentCountTokensHttpPipeline } from './chat/gemini-generate-content-count-tokens/http.ts';
import { createOpenAIChatCompletionsBody } from './chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsEgress } from './chat/openai-chat-completions/egress.ts';
import { createOpenAIChatCompletionsHttp } from './chat/openai-chat-completions/http.ts';
import { createOpenAICompletionsHttpPipeline } from './chat/openai-completions/http.ts';
import { createOpenAIResponsesBody } from './chat/openai-responses/body.ts';
import { createOpenAIResponsesEgress } from './chat/openai-responses/egress.ts';
import { createOpenAIResponsesHttp } from './chat/openai-responses/http.ts';
import {
  createOpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketEntry,
} from './chat/openai-responses/websocket.ts';
import { createOpenAIResponsesCompactHttp } from './chat/openai-responses-compact/http.ts';
import {
  gatewayHttpFacts,
  type GatewayHttpRequestFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from './common/facts.ts';
import { pluginsByKind } from './common/lib/plugins.ts';
import type { GatewayServices } from './common/services.ts';
import { httpDispatch } from './common/stages/http-dispatch.ts';
import { stripAuthenticationHeaders } from './common/stages/strip-auth-headers.ts';
import { createDecisionHttpPipeline } from './decision/decision/http.ts';
import { createOpenAIEmbeddingsHttpPipeline } from './embedding/openai-embeddings/http.ts';
import { createOpenAIImagesEditsHttpPipeline } from './image/openai-images-edits/http.ts';
import {
  createOpenAIImagesEditsOperation,
  type OpenAIImagesEditsOperationEntry,
  type OpenAIImagesEditsOperationExit,
} from './image/openai-images-edits/operation.ts';
import { createOpenAIImagesGenerationsHttpPipeline } from './image/openai-images-generations/http.ts';
import {
  createOpenAIImagesGenerationsOperation,
  type OpenAIImagesGenerationsOperationEntry,
  type OpenAIImagesGenerationsOperationExit,
} from './image/openai-images-generations/operation.ts';
import { createRerankHttpPipeline } from './rerank/rerank/http.ts';
import { createAlphaSearchHttpPipeline } from './search/alpha-search/http.ts';
import {
  createAlphaSearchOperation,
  type AlphaSearchOperationEntry,
  type AlphaSearchOperationExit,
} from './search/alpha-search/operation.ts';
import {
  createLocalWebSearchOperation,
  type LocalWebSearchRequestFacts,
  type LocalWebSearchResponseFacts,
  type LocalWebSearchServices,
} from './search/local-web-search/operation.ts';
import { createOpenAIAudioTranscriptionsHttpPipeline } from './transcription/openai-audio-transcriptions/http.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Entry } from '@floway-dev/pipeline';
import type { UpstreamPlugin } from '@floway-dev/upstream';

export type GatewayHttpEntry = Entry<GatewayHttpRequestFacts, HttpResponseExit, GatewayServices>;

export interface GatewayEntries {
  readonly httpEntry: GatewayHttpEntry;
  readonly openaiResponsesWebSocketEntry: OpenAIResponsesWebSocketEntry;
  readonly openaiImagesGenerationsOperation: Entry<
    OpenAIImagesGenerationsOperationEntry,
    OpenAIImagesGenerationsOperationExit,
    GatewayServices
  >;
  readonly openaiImagesEditsOperation: Entry<
    OpenAIImagesEditsOperationEntry,
    OpenAIImagesEditsOperationExit,
    GatewayServices
  >;
  readonly alphaSearchOperation: Entry<
    AlphaSearchOperationEntry,
    AlphaSearchOperationExit,
    GatewayServices
  >;
  readonly localWebSearchOperation: Entry<
    LocalWebSearchRequestFacts,
    LocalWebSearchResponseFacts,
    LocalWebSearchServices
  >;
}

const { compose } = gatewayHttpFacts;

export const assembleGatewayEntries = (
  plugins: readonly UpstreamPlugin[],
): GatewayEntries => {
  pluginsByKind(plugins);

  const openaiImagesGenerationsOperation = createOpenAIImagesGenerationsOperation(plugins);
  const openaiImagesEditsOperation = createOpenAIImagesEditsOperation(plugins);
  const alphaSearchOperation = createAlphaSearchOperation(plugins);
  const localWebSearchOperation = createLocalWebSearchOperation();

  const openaiChatCompletionsEgress = createOpenAIChatCompletionsEgress(plugins);
  const openaiResponsesEgress = createOpenAIResponsesEgress(plugins);
  const anthropicMessagesEgress = createAnthropicMessagesEgress(plugins);
  const geminiGenerateContentEgress = createGeminiGenerateContentEgress(plugins);

  const openaiChatCompletionsBody = createOpenAIChatCompletionsBody({
    egress: openaiChatCompletionsEgress,
    targets: {
      anthropicMessages: () => anthropicMessagesBody,
      openaiResponses: () => openaiResponsesBody,
      geminiGenerateContent: () => geminiGenerateContentBody,
    },
  });
  const openaiResponsesBody = createOpenAIResponsesBody({
    egress: openaiResponsesEgress,
    targets: {
      anthropicMessages: () => anthropicMessagesBody,
      openaiChatCompletions: () => openaiChatCompletionsBody,
      geminiGenerateContent: () => geminiGenerateContentBody,
    },
    subRequests: {
      alphaSearch: alphaSearchOperation,
      localWebSearch: localWebSearchOperation,
      imageGenerations: openaiImagesGenerationsOperation,
      imageEdits: openaiImagesEditsOperation,
    },
  });
  const anthropicMessagesBody = createAnthropicMessagesBody({
    egress: anthropicMessagesEgress,
    targets: {
      openaiResponses: () => openaiResponsesBody,
      openaiChatCompletions: () => openaiChatCompletionsBody,
      geminiGenerateContent: () => geminiGenerateContentBody,
    },
    search: {
      localWebSearch: localWebSearchOperation,
    },
  });
  const geminiGenerateContentBody = createGeminiGenerateContentBody({
    egress: geminiGenerateContentEgress,
    targets: {
      openaiChatCompletions: () => openaiChatCompletionsBody,
      anthropicMessages: () => anthropicMessagesBody,
      openaiResponses: () => openaiResponsesBody,
    },
  });

  const openaiResponsesWebSocketEntry = createOpenAIResponsesWebSocketEntry({
    body: openaiResponsesBody,
    plugins,
  });

  const httpEntry = asEntry(compose('gateway.http', {
    entry: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    exit: {
      http: required<HttpResponseFact | null>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    stages: [stripAuthenticationHeaders],
    ending: httpDispatch,
    targets: {
      openaiChatCompletions: createOpenAIChatCompletionsHttp({ body: openaiChatCompletionsBody, plugins }),
      openaiResponses: createOpenAIResponsesHttp({ body: openaiResponsesBody, plugins }),
      openaiResponsesCompact: createOpenAIResponsesCompactHttp({ generate: openaiResponsesBody, plugins }),
      anthropicMessages: createAnthropicMessagesHttp({ body: anthropicMessagesBody, plugins }),
      anthropicMessagesCountTokens: createAnthropicMessagesCountTokensHttpPipeline(plugins),
      geminiGenerateContent: createGeminiGenerateContentHttp({ body: geminiGenerateContentBody, plugins }),
      geminiGenerateContentCountTokens: createGeminiGenerateContentCountTokensHttpPipeline(plugins),
      openaiCompletions: createOpenAICompletionsHttpPipeline(plugins),
      openaiEmbeddings: createOpenAIEmbeddingsHttpPipeline(plugins),
      openaiImagesGenerations: createOpenAIImagesGenerationsHttpPipeline(plugins),
      openaiImagesEdits: createOpenAIImagesEditsHttpPipeline(plugins),
      openaiAudioTranscriptions: createOpenAIAudioTranscriptionsHttpPipeline(plugins),
      cohereV1Rerank: createRerankHttpPipeline(plugins, 'cohere-v1'),
      cohereV2Rerank: createRerankHttpPipeline(plugins, 'cohere-v2'),
      jinaV1Rerank: createRerankHttpPipeline(plugins, 'jina-v1'),
      voyageV1Rerank: createRerankHttpPipeline(plugins, 'voyage-v1'),
      typesafeSystemOne: createDecisionHttpPipeline(plugins, 'typesafe-systemone'),
      openAiDecisions: createDecisionHttpPipeline(plugins, 'openai-decisions'),
      alphaSearch: createAlphaSearchHttpPipeline(plugins),
    },
  }));

  return Object.freeze({
    httpEntry,
    openaiResponsesWebSocketEntry,
    openaiImagesGenerationsOperation,
    openaiImagesEditsOperation,
    alphaSearchOperation,
    localWebSearchOperation,
  });
};
