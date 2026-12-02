import type { FlagDefaults } from './flags.ts';
import type { UpstreamModelConfig } from './model-config.ts';
import type { UpstreamKind, UpstreamModel, UpstreamRecord, UpstreamSnapshot } from './model.ts';
import type { Fetcher } from './options.ts';
import type { UpstreamRuntimeRepo } from './repo.ts';
import type { UpstreamScheduledOptions } from './scheduled.ts';
import type { HttpHeaders, HttpResponseFact, HttpStreamError, HttpTransportResult } from '@floway-dev/http';
import { defineFacts, optional, required } from '@floway-dev/pipeline';
import type { FactSpace, ManagedStream, Pipeline } from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  AnthropicMessagesCountTokensResult,
  AnthropicMessagesPayload,
  AnthropicMessagesResult,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { JsonObject, ProtocolStreamError } from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type {
  GeminiGenerateContentCountTokensResult,
  GeminiGenerateContentPayload,
  GeminiGenerateContentResult,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIAudioTranscriptionsPayload, OpenAIAudioTranscriptionStreamItem } from '@floway-dev/protocols/openai-audio';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsResultEx,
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
  OpenAIResponsesResultEx,
  OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { CanonicalRerankRequest } from '@floway-dev/protocols/rerank';

export type InboundHeaderMatcher = string | RegExp;

export interface AnthropicMessagesRequestPayload {
  readonly body: AnthropicMessagesPayload;
  readonly anthropicBeta: readonly string[];
}

export interface UpstreamOperationMap {
  readonly openaiChatCompletions: {
    readonly payload: OpenAIChatCompletionsPayloadEx;
    readonly streamItem: OpenAIChatCompletionsStreamEvent;
    readonly result: OpenAIChatCompletionsResultEx;
  };
  readonly openaiResponses: {
    readonly payload: CanonicalOpenAIResponsesPayload;
    readonly streamItem: OpenAIResponsesStreamEventEx;
    readonly result: OpenAIResponsesResultEx;
  };
  readonly openaiResponsesCompact: {
    readonly payload: CanonicalOpenAIResponsesCompactPayload;
    readonly streamItem: never;
    readonly result: OpenAIResponsesCompactionResultEx;
  };
  readonly anthropicMessages: {
    readonly payload: AnthropicMessagesRequestPayload;
    readonly streamItem: AnthropicMessagesStreamEventEx;
    readonly result: AnthropicMessagesResult;
  };
  readonly anthropicMessagesCountTokens: {
    readonly payload: AnthropicMessagesRequestPayload;
    readonly streamItem: never;
    readonly result: AnthropicMessagesCountTokensResult;
  };
  readonly geminiGenerateContent: {
    readonly payload: GeminiGenerateContentPayload;
    readonly streamItem: GeminiGenerateContentStreamEvent;
    readonly result: GeminiGenerateContentResult;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly payload: GeminiGenerateContentPayload;
    readonly streamItem: never;
    readonly result: GeminiGenerateContentCountTokensResult;
  };
  readonly openaiCompletions: {
    readonly payload: OpenAICompletionsPayload;
    readonly streamItem: OpenAICompletionsStreamEvent;
    readonly result: OpenAICompletionsResult;
  };
  readonly openaiEmbeddings: {
    readonly payload: OpenAIEmbeddingsPayload;
    readonly streamItem: never;
    readonly result: JsonObject;
  };
  readonly openaiImagesGenerations: {
    readonly payload: OpenAIImagesGenerationsPayload;
    readonly streamItem: OpenAIImagesStreamItem;
    readonly result: JsonObject;
  };
  readonly openaiImagesEdits: {
    readonly payload: OpenAIImagesEditsPayload;
    readonly streamItem: OpenAIImagesStreamItem;
    readonly result: JsonObject;
  };
  readonly openaiAudioTranscriptions: {
    readonly payload: OpenAIAudioTranscriptionsPayload;
    readonly streamItem: OpenAIAudioTranscriptionStreamItem;
    readonly result: Uint8Array;
  };
  readonly rerank: {
    readonly payload: CanonicalRerankRequest;
    readonly streamItem: never;
    readonly result: Uint8Array;
  };
  readonly decision: {
    readonly payload: CanonicalDecisionRequest;
    readonly streamItem: never;
    readonly result: Uint8Array;
  };
  readonly alphaSearch: {
    readonly payload: JsonObject;
    readonly streamItem: never;
    readonly result: JsonObject;
  };
}

export type UpstreamOperation = keyof UpstreamOperationMap;
export type UpstreamPayload<Op extends UpstreamOperation> = UpstreamOperationMap[Op]['payload'];
export type UpstreamStreamItem<Op extends UpstreamOperation> = UpstreamOperationMap[Op]['streamItem'];
export type UpstreamResult<Op extends UpstreamOperation> = UpstreamOperationMap[Op]['result'];

export interface ProtocolError {
  readonly body: JsonObject | readonly unknown[] | string;
  readonly source: 'upstream' | 'local';
  readonly status?: number;
  readonly headers?: HttpHeaders;
}

// Non-conditional 3-arm union (with `UpstreamStreamItem<ScalarOp> = never`) so
// generic `<Op>` stage factories construct every arm directly without casts.
export type UpstreamOutcome<Op extends UpstreamOperation> =
  | { readonly kind: 'stream'; readonly stream: ManagedStream<UpstreamStreamItem<Op>, ProtocolStreamError<HttpStreamError>> }
  | { readonly kind: 'result'; readonly value: UpstreamResult<Op> }
  | { readonly kind: 'error'; readonly error: ProtocolError };

export interface UpstreamFetcherOptions {
  readonly purpose?: 'data-plane' | 'auxiliary';
}

export interface UpstreamServices {
  readonly fetcher: (upstream: UpstreamSnapshot, options?: UpstreamFetcherOptions) => Promise<Fetcher>;
  readonly repo: UpstreamRuntimeRepo;
  readonly imageProcessor?: ImageProcessor;
}

export interface UpstreamBaseRequestFacts {
  readonly 'http.headers': HttpHeaders;
  readonly 'http.url': string;
  readonly 'http.method': string;
  readonly 'http.body': Uint8Array | null;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
}

export interface UpstreamBaseResponseFacts {
  readonly 'http.result': HttpTransportResult;
  readonly http: HttpResponseFact | null;
  readonly usageModelKey: string;
}

export type UpstreamRequestFacts<Op extends UpstreamOperation> = UpstreamBaseRequestFacts & {
  readonly payload: UpstreamPayload<Op>;
};

export type UpstreamResponseFacts<Op extends UpstreamOperation> = UpstreamBaseResponseFacts & {
  readonly outcome: UpstreamOutcome<Op>;
};

export interface UpstreamRequestEntry<Op extends UpstreamOperation> {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly payload: UpstreamPayload<Op>;
}

export interface UpstreamResponseExit<Op extends UpstreamOperation> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly usageModelKey?: string;
}

export const upstreamBaseFacts = defineFacts<
  UpstreamBaseRequestFacts,
  UpstreamBaseResponseFacts,
  UpstreamServices
>({
  handles: {
    response: {
      'http.result': [['value', 'body']],
      http: [['body']],
    },
  },
});

const sharedOperationFacts = upstreamBaseFacts.extend<
  { readonly payload: UpstreamPayload<UpstreamOperation> },
  { readonly outcome: UpstreamOutcome<UpstreamOperation> }
>({
  handles: {
    response: {
      outcome: [['stream']],
    },
  },
});

export const upstreamOperationFacts = <Op extends UpstreamOperation>(): FactSpace<
  UpstreamRequestFacts<Op>,
  UpstreamResponseFacts<Op>,
  UpstreamServices
> => sharedOperationFacts as unknown as FactSpace<
  UpstreamRequestFacts<Op>,
  UpstreamResponseFacts<Op>,
  UpstreamServices
>;

export const upstreamEntrySlots = <Op extends UpstreamOperation>() => ({
  'http.headers': required<HttpHeaders>(),
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModel>(),
  payload: required<UpstreamPayload<Op>>(),
});

export const upstreamExitSlots = <Op extends UpstreamOperation>() => ({
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<Op>>(),
  usageModelKey: optional<string>(),
});

export type UpstreamPipeline<
  Op extends UpstreamOperation,
  S extends UpstreamServices = UpstreamServices,
> = Pipeline<
  UpstreamRequestEntry<Op>,
  UpstreamResponseExit<Op>,
  S,
  keyof UpstreamRequestEntry<Op>,
  keyof UpstreamResponseExit<Op>
>;

export type UpstreamPipelines<S extends UpstreamServices = UpstreamServices> = {
  readonly [Op in UpstreamOperation]?: UpstreamPipeline<Op, S>;
};

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

export interface UpstreamPlugin {
  readonly kind: UpstreamKind;
  readonly defaultFlags: FlagDefaults;
  readonly pipelines: UpstreamPipelines;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly runScheduledTask?: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
}
