import {
  gatewayFactsFor,
  type UsageObservation,
} from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import type { ChatDelivery } from '../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import type { Deferred, Pipeline } from '@floway-dev/pipeline';
import type { AliasRules } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesCompactPayload,
  CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type {
  ChatTargetApi,
  UpstreamModelSnapshot,
  UpstreamOutcome,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export interface CompactAttemptTarget {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly rules?: AliasRules;
  readonly operation: ChatTargetApi;
  readonly payload: CanonicalOpenAIResponsesCompactPayload;
}

export const openaiResponsesCompactSpace = gatewayFactsFor<'openaiResponsesCompact'>().extend<
  {
    delivery: ChatDelivery;
    modelExists: boolean;
    compactTargets: readonly CompactAttemptTarget[];
    target: ChatTargetApi;
  },
  object,
  GatewayServices
>();

export const compactGenerationPayload = ({
  prompt_cache_options: promptCacheOptions,
  ...payload
}: CanonicalOpenAIResponsesCompactPayload): CanonicalOpenAIResponsesPayload => ({
  ...payload,
  ...(promptCacheOptions == null ? {} : { prompt_cache_options: promptCacheOptions }),
});

export interface OpenAIResponsesCompactEgressEntry {
  readonly 'http.headers': HttpHeaders;
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModelSnapshot;
  readonly aliasRules?: AliasRules;
  readonly payload: CanonicalOpenAIResponsesCompactPayload;
}

export interface OpenAIResponsesCompactEgressExit {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponsesCompact'>;
  readonly usage?: Deferred<UsageObservation>;
}

export type OpenAIResponsesCompactEgressPipeline = Pipeline<
  OpenAIResponsesCompactEgressEntry,
  OpenAIResponsesCompactEgressExit,
  GatewayServices
>;
