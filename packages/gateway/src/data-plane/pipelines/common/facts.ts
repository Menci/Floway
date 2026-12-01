import type { GatewayServices } from './services.ts';
import type { UsageQuantities } from '../../../repo/types.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { defineFacts, type Deferred, type FactSpace } from '@floway-dev/pipeline';
import type { AliasRules, PricingRuntimeFacts } from '@floway-dev/protocols/common';
import {
  upstreamFactsFor,
  type ChatTargetApi,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamRequestFacts,
  type UpstreamResponseFacts,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface CandidateEntry {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly rules?: AliasRules;
}

export interface SelectedCandidate {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly targetApi?: ChatTargetApi;
  readonly aliasRules?: AliasRules;
}

export interface MeasuredUsage {
  readonly quantities: UsageQuantities;
  readonly pricingFacts: PricingRuntimeFacts;
  readonly reported: boolean;
}

export type UsageObservation =
  | { readonly kind: 'observed'; readonly usage: readonly [] }
  | { readonly kind: 'observed'; readonly usage: readonly MeasuredUsage[]; readonly modelKey: string }
  | { readonly kind: 'upstream-error' }
  | { readonly kind: 'local' };

export interface ChatDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk?: boolean;
  readonly expectedChoices?: number;
  readonly createdAt?: number;
}

export interface GatewayHttpRequestFacts {
  'http.url': string;
  'http.method': string;
  'http.headers': HttpHeaders;
  'http.body': Uint8Array | null;
  'serve.startedAt': number;
}

export interface GatewayHttpResponseFacts {
  http: HttpResponseFact | null;
  usage: Deferred<UsageObservation>;
  candidate: SelectedCandidate;
}

export interface HttpResponseExit {
  readonly http: HttpResponseFact | null;
  readonly usage?: Deferred<UsageObservation>;
  readonly candidate?: SelectedCandidate;
}

export interface GatewayPrivateRequestFacts {
  'serve.startedAt': number;
  requestedModel: string;
  candidates: readonly CandidateEntry[];
  aliasRules: AliasRules;
  delivery: ChatDelivery;
}

export interface GatewayPrivateResponseFacts {
  usage: Deferred<UsageObservation>;
  candidate: SelectedCandidate;
}

export type GatewayRequestFacts<Op extends UpstreamOperation> =
  UpstreamRequestFacts<Op> & GatewayPrivateRequestFacts;

export type GatewayResponseFacts<Op extends UpstreamOperation> =
  UpstreamResponseFacts<Op> & GatewayPrivateResponseFacts;

export type GatewayFactSpace<Op extends UpstreamOperation> = FactSpace<
  GatewayRequestFacts<Op>,
  GatewayResponseFacts<Op>,
  GatewayServices
>;

export const gatewayHttpFacts = defineFacts<
  GatewayHttpRequestFacts,
  GatewayHttpResponseFacts,
  GatewayServices
>();

export const gatewayFactsFor = <Op extends UpstreamOperation>(): GatewayFactSpace<Op> =>
  upstreamFactsFor<Op>().extend<GatewayPrivateRequestFacts, GatewayPrivateResponseFacts, GatewayServices>();
