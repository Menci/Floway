import type { UsageEntry } from './lib/usage.ts';
import type {
  WebSearchBackend,
  WebSearchBackendName,
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from './lib/web-search-types.ts';
import type { GatewayServices } from './services.ts';
import type { ApiKey, User } from '../../../repo/types.ts';
import type { ModelCandidate } from '../../models/resolution.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import type { Deferred, Entry, FactSpace } from '@floway-dev/pipeline';
import type { AliasRules, JsonObject } from '@floway-dev/protocols/common';
import type { OpenAIImagesEditsPayload, OpenAIImagesGenerationsPayload } from '@floway-dev/protocols/openai-images';
import {
  upstreamBaseFacts,
  type UpstreamBaseRequestFacts,
  type UpstreamBaseResponseFacts,
  type UpstreamModel,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export type { UsageEntry } from './lib/usage.ts';

export const CHAT_TARGET_APIS = [
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiResponses',
  'openaiChatCompletions',
] as const;

export type ChatTargetApi = typeof CHAT_TARGET_APIS[number];

export interface GatewayAuth {
  readonly apiKey: ApiKey;
  readonly user: User;
}

export interface SelectedCandidate {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly targetApi?: ChatTargetApi;
  readonly rules?: AliasRules;
}

export interface GatewayBaseExtraRequestFacts {
  readonly 'serve.startedAt': number;
  readonly auth: GatewayAuth;
  readonly requestedModel: string;
  readonly candidates: readonly ModelCandidate[];
  readonly sawModel: boolean;
  readonly candidate: ModelCandidate;
}

export interface GatewayBaseExtraResponseFacts {
  readonly selectedCandidate: SelectedCandidate;
  readonly usage: Deferred<readonly UsageEntry[]>;
}

export type GatewayBaseRequestFacts = UpstreamBaseRequestFacts & GatewayBaseExtraRequestFacts;
export type GatewayBaseResponseFacts = UpstreamBaseResponseFacts & GatewayBaseExtraResponseFacts;

export type GatewayRequestFacts<Op extends UpstreamOperation> = GatewayBaseRequestFacts & {
  readonly payload: UpstreamPayload<Op>;
};

export type GatewayResponseFacts<Op extends UpstreamOperation> = GatewayBaseResponseFacts & {
  readonly outcome: UpstreamOutcome<Op>;
};

export const gatewayBaseFacts: FactSpace<
  GatewayBaseRequestFacts,
  GatewayBaseResponseFacts,
  GatewayServices
> = upstreamBaseFacts.extend<
  GatewayBaseExtraRequestFacts,
  GatewayBaseExtraResponseFacts,
  GatewayServices
>();

const sharedGatewayOperationFacts = gatewayBaseFacts.extend<
  { readonly payload: UpstreamPayload<UpstreamOperation> },
  { readonly outcome: UpstreamOutcome<UpstreamOperation> },
  GatewayServices
>({
  handles: {
    response: {
      outcome: [['stream']],
    },
  },
});

export const gatewayOperationFacts = <Op extends UpstreamOperation>(): FactSpace<
  GatewayRequestFacts<Op>,
  GatewayResponseFacts<Op>,
  GatewayServices
> => sharedGatewayOperationFacts as unknown as FactSpace<
  GatewayRequestFacts<Op>,
  GatewayResponseFacts<Op>,
  GatewayServices
>;

export type OpenAIImagesGenerationsOperationEntry = Entry<
  {
    readonly 'http.headers': HttpHeaders;
    readonly auth: GatewayAuth;
    readonly requestedModel: string;
    readonly payload: OpenAIImagesGenerationsPayload;
  },
  {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesGenerations'>;
  },
  GatewayServices
>;

export type OpenAIImagesEditsOperationEntry = Entry<
  {
    readonly 'http.headers': HttpHeaders;
    readonly auth: GatewayAuth;
    readonly requestedModel: string;
    readonly payload: OpenAIImagesEditsPayload;
  },
  {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'openaiImagesEdits'>;
  },
  GatewayServices
>;

export type AlphaSearchOperationEntry = Entry<
  {
    readonly 'http.headers': HttpHeaders;
    readonly auth: GatewayAuth;
    readonly requestedModel: string;
    readonly upstreamId: string;
    readonly payload: JsonObject;
  },
  {
    readonly http: HttpResponseFact | null;
    readonly outcome: UpstreamOutcome<'alphaSearch'>;
  },
  GatewayServices
>;

export type LocalWebSearchQueryEntry = Entry<
  {
    readonly auth: GatewayAuth;
    readonly backend: WebSearchBackend;
    readonly backendName: WebSearchBackendName;
    readonly request: Omit<WebSearchBackendRequest, 'signal'>;
  },
  {
    readonly result: WebSearchBackendResult;
  },
  GatewayServices
>;

export type LocalWebSearchFetchPageEntry = Entry<
  {
    readonly auth: GatewayAuth;
    readonly backend: WebSearchBackend;
    readonly backendName: WebSearchBackendName;
    readonly request: Omit<WebSearchFetchPageRequest, 'signal'>;
  },
  {
    readonly result: WebSearchFetchPageResult;
  },
  GatewayServices
>;

export interface GatewaySubRequestEntries {
  readonly imageGenerations: OpenAIImagesGenerationsOperationEntry;
  readonly imageEdits: OpenAIImagesEditsOperationEntry;
  readonly alphaSearch: AlphaSearchOperationEntry;
  readonly localWebSearchQuery: LocalWebSearchQueryEntry;
  readonly localWebSearchFetchPage: LocalWebSearchFetchPageEntry;
}
