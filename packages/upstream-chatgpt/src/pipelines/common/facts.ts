import type { HttpHeaders, HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import { defineFacts, type Secret } from '@floway-dev/pipeline';
import { upstreamFactsFor, type ProtocolError, type UpstreamOperation, type UpstreamServices, type UpstreamSnapshot } from '@floway-dev/upstream';

export interface ChatGPTAuthFact {
  readonly bearer: Secret<string>;
  readonly accountId: string | null;
  readonly installationId: string;
}

export interface ChatGPTExtraRequestFacts {
  'chatgpt.auth': ChatGPTAuthFact;
}

export interface ChatGPTExtraResponseFacts {
  'chatgpt.error': ProtocolError;
}

export interface ChatGPTCommonRequestFacts extends ChatGPTExtraRequestFacts {
  'http.headers': HttpHeaders;
  'http.url': string;
  'http.method': string;
  'http.body': Uint8Array | null;
  upstream: UpstreamSnapshot;
}

export interface ChatGPTCommonResponseFacts extends ChatGPTExtraResponseFacts {
  http: HttpResponseFact | null;
  'http.error': HttpStreamError;
}

export const chatgptCommonFacts = defineFacts<ChatGPTCommonRequestFacts, ChatGPTCommonResponseFacts, UpstreamServices>();

export const chatgptFactsFor = <Op extends UpstreamOperation>() =>
  upstreamFactsFor<Op>().extend<ChatGPTExtraRequestFacts, ChatGPTExtraResponseFacts>();
