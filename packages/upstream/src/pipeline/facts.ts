import type { OpenAIAudioTranscriptionRequest } from '../audio.ts';
import type { FlagDefaults, FlagOverrides } from '../flags.ts';
import type { OpenAIImagesEditsRequest } from '../images.ts';
import { encodeJsonBody } from '../json-request.ts';
import type { UpstreamModelConfig } from '../model-config.ts';
import type { ModelPrefixConfig } from '../model-prefix.ts';
import type { ProxyFallbackEntry, UpstreamKind, UpstreamModel, UpstreamRecord } from '../model.ts';
import type { Fetcher } from '../options.ts';
import type { UpstreamRuntimeRepo } from '../repo.ts';
import type { UpstreamScheduledOptions } from '../scheduled.ts';
import {
  defineFacts,
  optional,
  required,
  setHeader,
  type FactSpace,
  type FactsFromSpec,
  type HttpHeaders,
  type Logger,
  type Pipeline,
  type Result,
  type Stream,
} from '@floway-dev/pipeline';
import type { ImageProcessor } from '@floway-dev/platform';
import type {
  AnthropicMessagesPayload,
  AnthropicMessagesResult,
  AnthropicMessagesStreamEventEx,
} from '@floway-dev/protocols/anthropic-messages';
import type { ProtocolStreamError } from '@floway-dev/protocols/common';
import type { CanonicalDecisionRequest } from '@floway-dev/protocols/decision';
import type {
  GeminiGenerateContentPayload,
  GeminiGenerateContentResult,
  GeminiGenerateContentStreamEvent,
} from '@floway-dev/protocols/gemini-generate-content';
import type { OpenAIAudioTranscriptionStreamItem } from '@floway-dev/protocols/openai-audio';
import type {
  OpenAIChatCompletionsPayloadEx,
  OpenAIChatCompletionsResultEx,
  OpenAIChatCompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-chat-completions';
import type {
  OpenAICompletionsPayload,
  OpenAICompletionsResult,
  OpenAICompletionsStreamEventEx,
} from '@floway-dev/protocols/openai-completions';
import type { OpenAIEmbeddingsPayload } from '@floway-dev/protocols/openai-embeddings';
import type {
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

// Immutable operator configuration snapshot for a single upstream. Excludes
// volatile runtime state and live services so facts remain pure data.
export interface UpstreamSnapshot {
  readonly id: string;
  readonly kind: UpstreamKind;
  readonly name: string;
  readonly enabled: boolean;
  readonly usageRefreshIntervalMinutes: number;
  readonly sortOrder: number;
  readonly config: unknown;
  readonly flagOverrides: FlagOverrides;
  readonly disabledPublicModelIds: readonly string[];
  readonly proxyFallbackList: readonly ProxyFallbackEntry[];
  readonly modelPrefix: ModelPrefixConfig | null;
  readonly hue: number;
}

export const toUpstreamSnapshot = (record: UpstreamRecord): UpstreamSnapshot => ({
  id: record.id,
  kind: record.kind,
  name: record.name,
  enabled: record.enabled,
  usageRefreshIntervalMinutes: record.usageRefreshIntervalMinutes,
  sortOrder: record.sortOrder,
  config: record.config,
  flagOverrides: record.flagOverrides,
  disabledPublicModelIds: record.disabledPublicModelIds,
  proxyFallbackList: record.proxyFallbackList,
  modelPrefix: record.modelPrefix,
  hue: record.hue,
});

export interface FetcherOptions {
  // Set only by `httpTerminal` for inference HTTP calls so gateway `HttpCapture`
  // and TTFT stamping exclude auxiliary token exchanges and detached probes.
  readonly capture?: boolean;
}

export interface UpstreamServices {
  readonly fetcher: (upstream: UpstreamSnapshot, options?: FetcherOptions) => Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly log: Logger;
  readonly imageProcessor?: ImageProcessor;
}

export type HttpTransportError =
  | { readonly kind: 'aborted'; readonly reason?: unknown }
  | { readonly kind: 'transport'; readonly message: string; readonly cause?: unknown };

export interface HttpResponseFact {
  readonly status: number;
  readonly statusText: string;
  readonly headers: HttpHeaders;
}

export interface HttpTransportResponse {
  readonly head: HttpResponseFact;
  readonly body: Stream<Uint8Array, HttpTransportError> | null;
}

export type HttpTransportResult = Result<HttpTransportResponse, HttpTransportError>;

export interface ProtocolError {
  readonly body: Uint8Array | null;
  readonly source: 'upstream' | 'local';
  readonly status?: number;
  readonly headers?: HttpHeaders;
}

const textEncoder = new TextEncoder();

export const jsonProtocolError = (
  status: number,
  payload: unknown,
  source: 'upstream' | 'local',
  headers?: HttpHeaders,
): ProtocolError => ({
  status,
  headers: headers === undefined
    ? [['content-type', 'application/json']]
    : setHeader(headers, 'content-type', 'application/json'),
  body: encodeJsonBody(payload),
  source,
});

export const textProtocolError = (
  status: number,
  message: string,
  source: 'upstream' | 'local',
  headers?: HttpHeaders,
): ProtocolError => ({
  status,
  headers: headers === undefined
    ? [['content-type', 'text/plain; charset=utf-8']]
    : setHeader(headers, 'content-type', 'text/plain; charset=utf-8'),
  body: textEncoder.encode(message),
  source,
});

export const upstreamHttpProtocolError = (
  head: HttpResponseFact,
  body: Uint8Array | null,
): ProtocolError => ({
  status: head.status,
  headers: head.headers,
  body,
  source: 'upstream',
});

export interface AnthropicMessagesUpstreamPayload {
  readonly body: AnthropicMessagesPayload;
  readonly anthropicBeta: readonly string[];
}

export type { OpenAIAudioTranscriptionStreamItem };

export interface UpstreamOpMap {
  readonly openaiChatCompletions: {
    readonly request: OpenAIChatCompletionsPayloadEx;
    readonly event: OpenAIChatCompletionsStreamEventEx;
    readonly result: OpenAIChatCompletionsResultEx;
  };
  readonly openaiResponses: {
    readonly request: CanonicalOpenAIResponsesPayload;
    readonly event: OpenAIResponsesStreamEventEx;
    readonly result: OpenAIResponsesResultEx;
  };
  readonly openaiResponsesCompact: {
    readonly request: CanonicalOpenAIResponsesCompactPayload;
    readonly event: never;
    readonly result: OpenAIResponsesCompactionResultEx;
  };
  readonly anthropicMessages: {
    readonly request: AnthropicMessagesUpstreamPayload;
    readonly event: AnthropicMessagesStreamEventEx;
    readonly result: AnthropicMessagesResult;
  };
  readonly anthropicMessagesCountTokens: {
    readonly request: AnthropicMessagesUpstreamPayload;
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly geminiGenerateContent: {
    readonly request: GeminiGenerateContentPayload;
    readonly event: GeminiGenerateContentStreamEvent;
    readonly result: GeminiGenerateContentResult;
  };
  readonly geminiGenerateContentCountTokens: {
    readonly request: GeminiGenerateContentPayload;
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly openaiCompletions: {
    readonly request: OpenAICompletionsPayload;
    readonly event: OpenAICompletionsStreamEventEx;
    readonly result: OpenAICompletionsResult;
  };
  readonly openaiEmbeddings: {
    readonly request: OpenAIEmbeddingsPayload;
    readonly event: never;
    readonly result: Record<string, unknown>;
  };
  readonly openaiImagesGenerations: {
    readonly request: OpenAIImagesGenerationsPayload;
    readonly event: OpenAIImagesStreamItem;
    readonly result: Record<string, unknown>;
  };
  readonly openaiImagesEdits: {
    readonly request: OpenAIImagesEditsRequest;
    readonly event: OpenAIImagesStreamItem;
    readonly result: Record<string, unknown>;
  };
  readonly openaiAudioTranscriptions: {
    readonly request: OpenAIAudioTranscriptionRequest;
    readonly event: OpenAIAudioTranscriptionStreamItem;
    readonly result: Uint8Array;
  };
  readonly rerank: {
    readonly request: CanonicalRerankRequest;
    readonly event: never;
    readonly result: Uint8Array;
  };
  readonly decision: {
    readonly request: CanonicalDecisionRequest;
    readonly event: never;
    readonly result: Uint8Array;
  };
  readonly alphaSearch: {
    readonly request: Record<string, unknown>;
    readonly event: never;
    readonly result: Uint8Array;
  };
}

export type UpstreamOp = keyof UpstreamOpMap;
export type UpstreamRequestPayload<Op extends UpstreamOp> = UpstreamOpMap[Op]['request'];
export type UpstreamStreamEvent<Op extends UpstreamOp> = UpstreamOpMap[Op]['event'];
export type UpstreamResult<Op extends UpstreamOp> = UpstreamOpMap[Op]['result'];
export type UpstreamStreamError = ProtocolStreamError<HttpTransportError>;

export interface UpstreamStreamOutcome<TEvent> {
  readonly kind: 'stream';
  readonly stream: Stream<TEvent, UpstreamStreamError>;
}

export interface UpstreamResultOutcome<TResult> {
  readonly kind: 'result';
  readonly value: TResult;
}

export interface UpstreamErrorOutcome {
  readonly kind: 'error';
  readonly error: ProtocolError;
}

export type UpstreamOutcome<Op extends UpstreamOp> =
  [UpstreamStreamEvent<Op>] extends [never]
    ? UpstreamResultOutcome<UpstreamResult<Op>> | UpstreamErrorOutcome
    : UpstreamStreamOutcome<UpstreamStreamEvent<Op>>
      | UpstreamResultOutcome<UpstreamResult<Op>>
      | UpstreamErrorOutcome;

export interface UpstreamBaseRequestFacts {
  'http.headers': HttpHeaders;
  'http.url': string;
  'http.method': string;
  'http.body': Uint8Array | null;
  upstream: UpstreamSnapshot;
  model: UpstreamModel;
}

export interface UpstreamBaseResponseFacts {
  'http.result': HttpTransportResult;
  http: HttpResponseFact | null;
  usageModelKey: string;
}

export const upstreamBaseFacts = defineFacts<
  UpstreamBaseRequestFacts,
  UpstreamBaseResponseFacts,
  UpstreamServices
>({
  streams: {
    response: {
      'http.result': res => (res.ok ? res.value.body : null),
    },
  },
});

export interface UpstreamRequestFacts<Op extends UpstreamOp> extends UpstreamBaseRequestFacts {
  payload: UpstreamRequestPayload<Op>;
}

export interface UpstreamResponseFacts<Op extends UpstreamOp> extends UpstreamBaseResponseFacts {
  outcome: UpstreamOutcome<Op>;
}

export const UPSTREAM_PIPELINE_ENTRY = {
  'http.headers': required,
  upstream: required,
  model: required,
  payload: required,
} as const;

export const UPSTREAM_PIPELINE_EXIT = {
  http: required,
  outcome: required,
  usageModelKey: optional,
} as const;

export type UpstreamPipelineEntryFacts<Op extends UpstreamOp> = FactsFromSpec<
  UpstreamRequestFacts<Op>,
  typeof UPSTREAM_PIPELINE_ENTRY
>;

export type UpstreamPipelineExitFacts<Op extends UpstreamOp> = FactsFromSpec<
  UpstreamResponseFacts<Op>,
  typeof UPSTREAM_PIPELINE_EXIT
>;

export type UpstreamPipeline<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> = Pipeline<UpstreamPipelineEntryFacts<Op>, UpstreamPipelineExitFacts<Op>, S>;

export type UpstreamPipelineMap = {
  readonly [Op in UpstreamOp]?: UpstreamPipeline<Op, UpstreamServices>;
};

export type UpstreamOpFactSpace<
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
> = FactSpace<UpstreamRequestFacts<Op>, UpstreamResponseFacts<Op>, S>;

type AnyUpstreamOutcome =
  | UpstreamStreamOutcome<unknown>
  | UpstreamResultOutcome<unknown>
  | UpstreamErrorOutcome;

const baseUpstreamOpSpace = upstreamBaseFacts.extend<
  { payload: unknown },
  { outcome: AnyUpstreamOutcome },
  UpstreamServices
>({
  streams: {
    response: {
      outcome: value => (value.kind === 'stream' ? value.stream : null),
    },
  },
});

export const defineUpstreamOpFacts = <
  Op extends UpstreamOp,
  S extends UpstreamServices = UpstreamServices,
>(): UpstreamOpFactSpace<Op, S> =>
  baseUpstreamOpSpace as unknown as UpstreamOpFactSpace<Op, S>;

export type InboundHeaderMatcher = string | RegExp;

export interface UpstreamGetModelsOptions {
  readonly fetcher: Fetcher;
  readonly repo: UpstreamRuntimeRepo;
  readonly manualModels?: readonly UpstreamModelConfig[];
}

export interface UpstreamPlugin {
  readonly kind: UpstreamKind;
  readonly defaultFlags: FlagDefaults;
  readonly pipelines: UpstreamPipelineMap;
  readonly getModels: (record: UpstreamRecord, options: UpstreamGetModelsOptions) => Promise<readonly UpstreamModel[]>;
  readonly runScheduledTask: (record: UpstreamRecord, options: UpstreamScheduledOptions) => Promise<void>;
}
