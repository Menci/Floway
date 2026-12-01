import type { FlagId } from './flags.ts';
import type { ProxyFallbackEntry, UpstreamKind, UpstreamModel, UpstreamRecord } from './model.ts';
import type { Fetcher } from './options.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { defineFacts } from '@floway-dev/pipeline';
import type { FactSpace, ManagedStream, Pipeline } from '@floway-dev/pipeline';
import type {
  AnthropicMessagesCountTokensPayload,
  AnthropicMessagesCountTokensResult,
  AnthropicMessagesPayload,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { JsonObject, ProtocolDecodeError } from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest, CanonicalDecisionResponse } from '@floway-dev/protocols/decision';
import type {
  GeminiGenerateContentCountTokensPayload,
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayload,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type {
  OpenAIAudioTranscriptionsPayload,
  OpenAIAudioTranscriptionStreamItem,
} from '@floway-dev/protocols/openai-audio';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsStreamEvent,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAICompletionsPayload,
  OpenAICompletionsResult,
  OpenAICompletionsStreamEvent,
} from '@floway-dev/protocols/openai-completions';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type {
  OpenAIImagesEditsPayload,
  OpenAIImagesGenerationsPayload,
  OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesCompactionResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { CanonicalRerankRequest, CanonicalRerankResponse } from '@floway-dev/protocols/rerank';

export type ChatTargetApi = 'anthropicMessages' | 'geminiGenerateContent' | 'openaiResponses' | 'openaiChatCompletions';

export interface UpstreamSnapshot {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly name: string;
  readonly config: unknown;
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
}

export const toUpstreamSnapshot = ({
  id,
  kind,
  name,
  config,
  proxyFallbackList,
}: UpstreamRecord): UpstreamSnapshot => ({
  id,
  kind,
  name,
  config,
  proxyFallbackList: proxyFallbackList.map(entry => ({
    id: entry.id,
    ...(entry.colos === undefined ? {} : { colos: [...entry.colos] }),
  })),
});

export type UpstreamModelSnapshot = Readonly<Omit<UpstreamModel, 'enabledFlags' | 'flagOverrides'>> & {
  readonly enabledFlags: readonly FlagId[];
};

export const toUpstreamModelSnapshot = ({
  enabledFlags,
  flagOverrides,
  ...model
}: UpstreamModel): UpstreamModelSnapshot => ({
  ...model,
  enabledFlags: [...enabledFlags],
});

export type ProtocolStreamError = HttpStreamError | ProtocolDecodeError;

export interface ProtocolError<Body = unknown> {
  kind: 'error';
  source: 'upstream' | 'local';
  error: Body;
}

export interface ProtocolStream<Event> {
  kind: 'stream';
  stream: ManagedStream<Event, ProtocolStreamError>;
}

export interface ProtocolResult<Output> {
  kind: 'result';
  result: Output;
}

export type ProtocolOutcome<Event, Output> = ProtocolError
  | ([Event] extends [never] ? never : ProtocolStream<Event>)
  | ([Output] extends [never] ? never : ProtocolResult<Output>);

type Operation<Request, Event, Output> = { request: Request; event: Event; result: Output };

interface Operations {
  alphaSearch: Operation<JsonObject, never, Uint8Array | JsonObject>;
  anthropicMessages: Operation<AnthropicMessagesPayload, AnthropicMessagesStreamEventEx, never>;
  anthropicMessagesCountTokens: Operation<AnthropicMessagesCountTokensPayload, never, AnthropicMessagesCountTokensResult | null>;
  decision: Operation<CanonicalDecisionRequest, never, Uint8Array | CanonicalDecisionResponse>;
  geminiGenerateContent: Operation<GeminiGenerateContentPayload, GeminiGenerateContentStreamEvent, never>;
  geminiGenerateContentCountTokens: Operation<GeminiGenerateContentCountTokensPayload, never, GeminiGenerateContentCountTokensResult | null>;
  openaiAudioTranscriptions: Operation<OpenAIAudioTranscriptionsPayload, OpenAIAudioTranscriptionStreamItem, Uint8Array>;
  openaiChatCompletions: Operation<OpenAIChatCompletionsPayloadEx, OpenAIChatCompletionsStreamEvent, never>;
  openaiCompletions: Operation<OpenAICompletionsPayload, OpenAICompletionsStreamEvent, OpenAICompletionsResult>;
  openaiEmbeddings: Operation<OpenAIEmbeddingsPayload, never, JsonObject>;
  openaiImagesEdits: Operation<OpenAIImagesEditsPayload, OpenAIImagesStreamItem, JsonObject>;
  openaiImagesGenerations: Operation<OpenAIImagesGenerationsPayload, OpenAIImagesStreamItem, JsonObject>;
  openaiResponses: Operation<CanonicalOpenAIResponsesPayload, OpenAIResponsesStreamEventEx, never>;
  openaiResponsesCompact: Operation<CanonicalOpenAIResponsesCompactPayload, never, OpenAIResponsesCompactionResultEx>;
  rerank: Operation<CanonicalRerankRequest, never, Uint8Array | CanonicalRerankResponse>;
}

export type UpstreamOperation = keyof Operations;
export type UpstreamPayload<Op extends UpstreamOperation> = Operations[Op]['request'];
export type UpstreamEvent<Op extends UpstreamOperation> = Operations[Op]['event'];
export type UpstreamResult<Op extends UpstreamOperation> = Operations[Op]['result'];
export type UpstreamOutcome<Op extends UpstreamOperation> = ProtocolOutcome<UpstreamEvent<Op>, UpstreamResult<Op>>;

export interface UpstreamServices {
  fetcher(upstream: UpstreamSnapshot): Promise<Fetcher>;
}

export interface UpstreamRequestFacts<Op extends UpstreamOperation> {
  'http.headers': HttpHeaders;
  'http.url': string;
  'http.method': string;
  'http.body': Uint8Array | null;
  upstream: UpstreamSnapshot;
  model: UpstreamModelSnapshot;
  payload: UpstreamPayload<Op>;
}

export interface UpstreamResponseFacts<Op extends UpstreamOperation> {
  http: HttpResponseFact | null;
  'http.error': HttpStreamError;
  outcome: UpstreamOutcome<Op>;
  usageModelKey: string;
}

export interface UpstreamEntryFacts<Op extends UpstreamOperation> {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly payload: UpstreamPayload<Op>;
}

export interface UpstreamExitFacts<Op extends UpstreamOperation> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly usageModelKey?: string;
}

export type UpstreamPipeline<Op extends UpstreamOperation, S = UpstreamServices> =
  Pipeline<UpstreamEntryFacts<Op>, UpstreamExitFacts<Op>, S>;

export type UpstreamFactSpace<Op extends UpstreamOperation> =
  FactSpace<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices>;

export const upstreamFactsFor = <Op extends UpstreamOperation>(): UpstreamFactSpace<Op> =>
  defineFacts<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, UpstreamServices>();
