import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import {
  upstreamFactsFor,
  type UpstreamModelSnapshot,
  type UpstreamOperation,
  type UpstreamOutcome,
  type UpstreamPayload,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const ollamaFactsFor = <Op extends UpstreamOperation>() => upstreamFactsFor<Op>();

export const ollamaEntryFor = <Op extends UpstreamOperation>() => ({
  'http.headers': required<HttpHeaders>(),
  upstream: required<UpstreamSnapshot>(),
  model: required<UpstreamModelSnapshot>(),
  payload: required<UpstreamPayload<Op>>(),
});

export const ollamaExitFor = <Op extends UpstreamOperation>() => ({
  http: required<HttpResponseFact | null>(),
  outcome: required<UpstreamOutcome<Op>>(),
});

export const ollamaDialRequestProvides = {
  'http.url': required<string>(),
  'http.method': required<string>(),
  'http.headers': required<HttpHeaders>(),
  'http.body': required<Uint8Array | null>(),
};

export const ollamaDialResponseNeeds = {
  http: required<HttpResponseFact | null>(),
  'http.error': optional<HttpStreamError>(),
};
