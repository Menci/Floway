import type {
  SearchResponseLength,
  WebSearchCallIR,
  WebSearchFilters,
  WebSearchOperation,
} from '../../../../tools/web-search/operations.ts';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
} from '../../../../tools/web-search/types.ts';
import {
  gatewayFactsFor,
  type CandidateEntry,
  type ChatDelivery,
  type GatewayHttpRequestFacts,
  type GatewayRequestFacts,
  type GatewayResponseFacts,
  type HttpResponseExit,
  type SelectedCandidate,
  type UsageObservation,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import {
  optional,
  required,
  type Deferred,
  type Entry,
  type FactSpace,
  type Pipeline,
} from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  ChatTargetApi,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface ChatAttemptTarget<Op extends ChatTargetApi> extends CandidateEntry {
  readonly operation: ChatTargetApi;
  readonly payload: UpstreamPayload<Op>;
}

export interface ChatPrivateRequestFacts<Op extends ChatTargetApi> {
  modelExists: boolean;
  target: ChatTargetApi;
  targets: readonly ChatAttemptTarget<Op>[];
}

export type ChatRequestFacts<Op extends ChatTargetApi> =
  GatewayRequestFacts<Op> & ChatPrivateRequestFacts<Op>;

export type ChatResponseFacts<Op extends ChatTargetApi> =
  GatewayResponseFacts<Op>;

export type ChatFactSpace<Op extends ChatTargetApi> = FactSpace<
  ChatRequestFacts<Op>,
  ChatResponseFacts<Op>,
  GatewayServices
>;

export const chatFactsFor = <Op extends ChatTargetApi>(): ChatFactSpace<Op> =>
  gatewayFactsFor<Op>().extend<ChatPrivateRequestFacts<Op>, object, GatewayServices>();

export interface ChatEgressEntryFacts<Op extends ChatTargetApi> {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly aliasRules?: AliasRules;
  readonly payload: UpstreamPayload<Op>;
}

export interface ChatEgressExitFacts<Op extends ChatTargetApi> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly usage: Deferred<UsageObservation>;
}

export type ChatEgressPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatEgressEntryFacts<Op>,
  ChatEgressExitFacts<Op>,
  GatewayServices
>;

export interface ChatBodyEntryFacts<Op extends ChatTargetApi> {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly aliasRules?: AliasRules;
  readonly target: ChatTargetApi;
  readonly payload: UpstreamPayload<Op>;
}

export interface ChatBodyExitFacts<Op extends ChatTargetApi> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly usage?: Deferred<UsageObservation>;
}

export type ChatBodyPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatBodyEntryFacts<Op>,
  ChatBodyExitFacts<Op>,
  GatewayServices
>;

export type ChatHttpPipeline = Pipeline<
  GatewayHttpRequestFacts,
  HttpResponseExit,
  GatewayServices
>;

export type ChatTargetRef<Op extends ChatTargetApi> =
  | ChatBodyPipeline<Op>
  | (() => ChatBodyPipeline<Op>);

export interface ChatBodyTargets {
  readonly anthropicMessages: ChatTargetRef<'anthropicMessages'>;
  readonly geminiGenerateContent: ChatTargetRef<'geminiGenerateContent'>;
  readonly openaiChatCompletions: ChatTargetRef<'openaiChatCompletions'>;
  readonly openaiResponses: ChatTargetRef<'openaiResponses'>;
}

export interface AlphaSearchSubRequestEntryFacts {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly payload: UpstreamPayload<'alphaSearch'>;
}

export interface AlphaSearchSubRequestExitFacts {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'alphaSearch'>;
  readonly candidate?: SelectedCandidate;
  readonly usage?: Deferred<UsageObservation>;
}

export type AlphaSearchSubRequestEntry = Entry<
  AlphaSearchSubRequestEntryFacts,
  AlphaSearchSubRequestExitFacts,
  GatewayServices
>;

export interface LocalWebSearchOptions {
  filters: WebSearchFilters;
  includeSearchActionSources: boolean;
  responseLength?: SearchResponseLength;
}

export type LocalWebSearchRequest =
  | { kind: 'provider'; query: Omit<WebSearchBackendRequest, 'signal'> }
  | (LocalWebSearchOptions & {
    kind: 'operations';
    operations:
      | { kind: 'single'; operation: WebSearchOperation }
      | { kind: 'multi-search'; searches: Extract<WebSearchOperation, { kind: 'search' }>[] };
  });

export interface LocalWebSearchAborted {
  kind: 'abort';
  cause: unknown;
}

export type LocalWebSearchResult =
  | LocalWebSearchAborted
  | { kind: 'provider'; result: WebSearchBackendResult }
  | { kind: 'operations'; result: WebSearchCallIR };

export interface LocalWebSearchSubRequestEntryFacts {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly webSearch: LocalWebSearchRequest;
}

export interface LocalWebSearchSubRequestExitFacts {
  readonly http: HttpResponseFact | null;
  readonly webSearch: LocalWebSearchResult;
}

export type LocalWebSearchSubRequestEntry = Entry<
  LocalWebSearchSubRequestEntryFacts,
  LocalWebSearchSubRequestExitFacts,
  GatewayServices
>;

export interface ChatSearchSubRequestEntries {
  readonly alphaSearch: AlphaSearchSubRequestEntry;
  readonly localWebSearch: LocalWebSearchSubRequestEntry;
}

export const chatHttpEntrySlots = () => ({
  'http.url': required<string>(),
  'http.method': required<string>(),
  'http.headers': required<HttpHeaders>(),
  'http.body': required<Uint8Array | null>(),
  'serve.startedAt': required<number>(),
}) as const;

export const chatHttpExitSlots = () => ({
  http: required<HttpResponseFact | null>(),
  usage: optional<Deferred<UsageObservation>>(),
  candidate: optional<SelectedCandidate>(),
}) as const;

export const chatBodyEntrySlots = <Op extends ChatTargetApi>() => ({
  'http.headers': required<HttpHeaders>(),
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModelSnapshot>(),
  aliasRules: optional<AliasRules>(),
  target: required<ChatTargetApi>(),
  payload: required<UpstreamPayload<Op>>(),
}) as const;

export const chatBodyExitSlots = <Op extends ChatTargetApi>() => ({
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<Op>>(),
  usage: optional<Deferred<UsageObservation>>(),
}) as const;

export const chatEgressEntrySlots = <Op extends ChatTargetApi>() => ({
  'http.headers': required<HttpHeaders>(),
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModelSnapshot>(),
  aliasRules: optional<AliasRules>(),
  payload: required<UpstreamPayload<Op>>(),
}) as const;

export const chatEgressExitSlots = <Op extends ChatTargetApi>() => ({
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<Op>>(),
  usage: required<Deferred<UsageObservation>>(),
}) as const;

export type { ChatDelivery };
