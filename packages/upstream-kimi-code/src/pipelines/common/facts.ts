import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { defineFacts } from '@floway-dev/pipeline';
import { upstreamFactsFor, type UpstreamOperation, type UpstreamServices, type UpstreamSnapshot } from '@floway-dev/upstream';

export interface KimiCodeCommonRequestFacts {
  'http.headers': HttpHeaders;
  upstream: UpstreamSnapshot;
}

export interface KimiCodeCommonResponseFacts {
  http: HttpResponseFact | null;
  'http.error': HttpStreamError;
}

export const kimiCodeCommonFacts = defineFacts<KimiCodeCommonRequestFacts, KimiCodeCommonResponseFacts, UpstreamServices>();

export const kimiCodeFactsFor = <Op extends UpstreamOperation>() => upstreamFactsFor<Op>();
