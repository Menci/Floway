import type { UsageEntry } from './lib/usage-normalization.ts';
import type {
  WebSearchBackendRequest,
  WebSearchBackendResult,
  WebSearchFetchPageRequest,
  WebSearchFetchPageResult,
} from './lib/web-search-types.ts';
import type { GatewayServices } from './services.ts';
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

export type { UsageEntry } from './lib/usage-normalization.ts';

export const CHAT_TARGET_APIS = [
  'anthropicMessages',
  'geminiGenerateContent',
  'openaiResponses',
  'openaiChatCompletions',
] as const;

export type ChatTargetApi = typeof CHAT_TARGET_APIS[number];

export interface SelectedCandidate {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
  readonly targetApi?: ChatTargetApi;
  readonly rules?: AliasRules;
}

export interface GatewayBaseExtraRequestFacts {
  readonly 'serve.startedAt': number;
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

export const gatewayOperationFacts = <Op extends UpstreamOperation>(): FactSpace<
  GatewayRequestFacts<Op>,
  GatewayResponseFacts<Op>,
  GatewayServices
> =>
  gatewayBaseFacts.extend<
    { readonly payload: UpstreamPayload<Op> },
    { readonly outcome: UpstreamOutcome<Op> }
  >({
    handles: {
      response: {
        outcome: { stream: true },
      },
    },
  });

export interface HttpPipelineEntryInput {
  readonly 'http.url': string;
  readonly 'http.method': string;
  readonly 'http.headers': HttpHeaders;
  readonly 'http.body': Uint8Array | null;
  readonly 'serve.startedAt': number;
}

export interface HttpPipelineEntryOutput {
  readonly http: HttpResponseFact | null;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

export type HttpPipelineEntry = Entry<HttpPipelineEntryInput, HttpPipelineEntryOutput, GatewayServices>;

export type OpenAIImagesGenerationsOperationEntry = Entry<
  {
    readonly 'http.headers': HttpHeaders;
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
    readonly request: Omit<WebSearchBackendRequest, 'signal'>;
  },
  {
    readonly result: WebSearchBackendResult;
  },
  GatewayServices
>;

export type LocalWebSearchFetchPageEntry = Entry<
  {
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
