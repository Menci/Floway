import { matchDataPlaneHttpRoute, type DataPlaneHttpRouteId } from '../http/routes-table.ts';
import { createAnthropicMessagesBodyPipeline } from './chat/anthropic-messages/body.ts';
import { createAnthropicMessagesHttpPipeline } from './chat/anthropic-messages/http.ts';
import { createAnthropicMessagesCountTokensBodyPipeline } from './chat/anthropic-messages-count-tokens/body.ts';
import { createAnthropicMessagesCountTokensHttpPipeline } from './chat/anthropic-messages-count-tokens/http.ts';
import type {
  ChatBodyTargets,
  ChatCountTokensBodyTargets,
} from './chat/common/facts.ts';
import { createGeminiGenerateContentBodyPipeline } from './chat/gemini-generate-content/body.ts';
import { createGeminiGenerateContentHttpPipeline } from './chat/gemini-generate-content/http.ts';
import { createGeminiGenerateContentCountTokensBodyPipeline } from './chat/gemini-generate-content-count-tokens/body.ts';
import { createGeminiGenerateContentCountTokensHttpPipeline } from './chat/gemini-generate-content-count-tokens/http.ts';
import { createOpenAIChatCompletionsBodyPipeline } from './chat/openai-chat-completions/body.ts';
import { createOpenAIChatCompletionsHttpPipeline } from './chat/openai-chat-completions/http.ts';
import { createOpenAICompletionsHttpPipeline } from './chat/openai-completions/http.ts';
import { createOpenAIResponsesBodyPipeline } from './chat/openai-responses/body.ts';
import { createOpenAIResponsesHttpPipeline } from './chat/openai-responses/http.ts';
import {
  createOpenAIResponsesWebSocketEntry,
  type OpenAIResponsesWebSocketEntry,
} from './chat/openai-responses/websocket.ts';
import { createOpenAIResponsesCompactHttpPipeline } from './chat/openai-responses-compact/http.ts';
import {
  gatewayBaseFacts,
  type GatewaySubRequestEntries,
  type HttpPipelineEntry,
  type HttpPipelineEntryInput,
  type HttpPipelineEntryOutput,
  type SelectedCandidate,
  type UsageEntry,
} from './common/facts.ts';
import type { GatewayServices } from './common/services.ts';
import { createHttpDispatchStage } from './common/stages/http-dispatch.ts';
import { stripAuthHeadersStage } from './common/stages/strip-auth-headers.ts';
import { createDecisionHttpPipeline } from './decision/decision/http.ts';
import { createOpenAIEmbeddingsHttpPipeline } from './embedding/openai-embeddings/http.ts';
import { createOpenAIImagesEditsHttpPipeline } from './image/openai-images-edits/http.ts';
import { createOpenAIImagesEditsOperationEntry } from './image/openai-images-edits/operation.ts';
import { createOpenAIImagesGenerationsHttpPipeline } from './image/openai-images-generations/http.ts';
import { createOpenAIImagesGenerationsOperationEntry } from './image/openai-images-generations/operation.ts';
import { createRerankHttpPipeline } from './rerank/rerank/http.ts';
import { createAlphaSearchHttpPipeline } from './search/alpha-search/http.ts';
import { createAlphaSearchOperationEntry } from './search/alpha-search/operation.ts';
import { localWebSearchFetchPageEntry } from './search/local-web-search-fetch-page/operation.ts';
import { localWebSearchQueryEntry } from './search/local-web-search-query/operation.ts';
import { createOpenAIAudioTranscriptionsHttpPipeline } from './transcription/openai-audio-transcriptions/http.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { asEntry, optional, required, type Deferred, type Pipeline } from '@floway-dev/pipeline';
import type { UpstreamKind, UpstreamPlugin } from '@floway-dev/upstream';

export interface DataPlanePipelines {
  readonly httpEntry: HttpPipelineEntry;
  readonly openaiResponsesWebSocketEntry: OpenAIResponsesWebSocketEntry;
  readonly subRequests: GatewaySubRequestEntries;
}

type DataPlaneHttpTargetPipeline = Pipeline<
  HttpPipelineEntryInput,
  HttpPipelineEntryOutput,
  GatewayServices,
  keyof HttpPipelineEntryInput,
  keyof HttpPipelineEntryOutput
>;

// Assembles and synchronously validates all seven checked gateway entries:
// the unified 19-route HTTP entry, the OpenAI Responses WebSocket entry, and
// the five `scope.run` sub-request entries (image generations, image edits,
// alpha search, local web search query, and local web search fetch page).
export const createDataPlanePipelines = (
  plugins: ReadonlyMap<UpstreamKind, UpstreamPlugin>,
): DataPlanePipelines => {
  const subRequests: GatewaySubRequestEntries = {
    imageGenerations: createOpenAIImagesGenerationsOperationEntry(plugins),
    imageEdits: createOpenAIImagesEditsOperationEntry(plugins),
    alphaSearch: createAlphaSearchOperationEntry(plugins),
    localWebSearchQuery: localWebSearchQueryEntry,
    localWebSearchFetchPage: localWebSearchFetchPageEntry,
  };

  const chatBodyTargets: ChatBodyTargets = {
    openaiChatCompletions: () => openaiChatCompletionsBody,
    openaiResponses: () => openaiResponsesBody,
    anthropicMessages: () => anthropicMessagesBody,
    geminiGenerateContent: () => geminiGenerateContentBody,
  };

  const openaiChatCompletionsBody = createOpenAIChatCompletionsBodyPipeline({
    plugins,
    targets: chatBodyTargets,
  });
  const openaiResponsesBody = createOpenAIResponsesBodyPipeline({
    plugins,
    targets: chatBodyTargets,
    subRequests,
  });
  const anthropicMessagesBody = createAnthropicMessagesBodyPipeline({
    plugins,
    targets: chatBodyTargets,
    subRequests,
  });
  const geminiGenerateContentBody = createGeminiGenerateContentBodyPipeline({
    plugins,
    targets: chatBodyTargets,
  });

  const countTokensBodyTargets: ChatCountTokensBodyTargets = {
    anthropicMessagesCountTokens: () => anthropicMessagesCountTokensBody,
    geminiGenerateContentCountTokens: () => geminiGenerateContentCountTokensBody,
  };

  const anthropicMessagesCountTokensBody = createAnthropicMessagesCountTokensBodyPipeline({
    plugins,
    countTokensTargets: countTokensBodyTargets,
  });
  const geminiGenerateContentCountTokensBody = createGeminiGenerateContentCountTokensBodyPipeline({
    plugins,
    countTokensTargets: countTokensBodyTargets,
  });

  const targets: Record<DataPlaneHttpRouteId, DataPlaneHttpTargetPipeline> = {
    openaiChatCompletions: createOpenAIChatCompletionsHttpPipeline({
      body: chatBodyTargets.openaiChatCompletions,
    }),
    openaiResponses: createOpenAIResponsesHttpPipeline({
      body: chatBodyTargets.openaiResponses,
    }),
    openaiResponsesCompact: createOpenAIResponsesCompactHttpPipeline({
      plugins,
      generate: chatBodyTargets.openaiResponses,
    }),
    anthropicMessages: createAnthropicMessagesHttpPipeline({
      body: chatBodyTargets.anthropicMessages,
    }),
    anthropicMessagesCountTokens: createAnthropicMessagesCountTokensHttpPipeline({
      body: countTokensBodyTargets.anthropicMessagesCountTokens,
    }),
    geminiGenerateContent: createGeminiGenerateContentHttpPipeline({
      body: chatBodyTargets.geminiGenerateContent,
    }),
    geminiGenerateContentCountTokens: createGeminiGenerateContentCountTokensHttpPipeline({
      body: countTokensBodyTargets.geminiGenerateContentCountTokens,
    }),
    openaiCompletions: createOpenAICompletionsHttpPipeline({ plugins }),
    openaiEmbeddings: createOpenAIEmbeddingsHttpPipeline(plugins),
    openaiImagesGenerations: createOpenAIImagesGenerationsHttpPipeline(plugins),
    openaiImagesEdits: createOpenAIImagesEditsHttpPipeline(plugins),
    openaiAudioTranscriptions: createOpenAIAudioTranscriptionsHttpPipeline(plugins),
    cohereV1Rerank: createRerankHttpPipeline('cohere-v1', plugins),
    cohereV2Rerank: createRerankHttpPipeline('cohere-v2', plugins),
    jinaV1Rerank: createRerankHttpPipeline('jina-v1', plugins),
    voyageV1Rerank: createRerankHttpPipeline('voyage-v1', plugins),
    typesafeSystemOne: createDecisionHttpPipeline('typesafe-systemone', plugins),
    openAiDecisions: createDecisionHttpPipeline('openai-decisions', plugins),
    alphaSearch: createAlphaSearchHttpPipeline(plugins),
  };

  const httpEntry: HttpPipelineEntry = asEntry(
    gatewayBaseFacts.compose('data-plane:http', {
      entry: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
        'serve.startedAt': required<number>(),
      },
      exit: {
        http: required<HttpResponseFact | null>(),
        selectedCandidate: optional<SelectedCandidate>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      stages: [stripAuthHeadersStage],
      ending: createHttpDispatchStage(matchDataPlaneHttpRoute),
      targets,
    }),
  );

  const openaiResponsesWebSocketEntry = createOpenAIResponsesWebSocketEntry({
    body: chatBodyTargets.openaiResponses,
  });

  return {
    httpEntry,
    openaiResponsesWebSocketEntry,
    subRequests,
  };
};
