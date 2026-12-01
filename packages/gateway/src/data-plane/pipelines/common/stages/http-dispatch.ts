import { matchDataPlaneHttpRoute, type DataPlaneHttpTarget } from '../../../http/routes.ts';
import {
  gatewayHttpFacts,
  type SelectedCandidate,
  type UsageObservation,
} from '../facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';

const { defineStage } = gatewayHttpFacts;

const HTTP_DISPATCH_EDGE = {
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
    provides: {},
    consumes: [],
  },
  response: {
    needs: {
      http: required<HttpResponseFact | null>(),
      usage: optional<Deferred<UsageObservation>>(),
      candidate: optional<SelectedCandidate>(),
    },
    provides: {},
    consumes: [],
  },
} as const;

const HTTP_DISPATCH_EDGES = {
  openaiChatCompletions: HTTP_DISPATCH_EDGE,
  openaiResponses: HTTP_DISPATCH_EDGE,
  openaiResponsesCompact: HTTP_DISPATCH_EDGE,
  anthropicMessages: HTTP_DISPATCH_EDGE,
  anthropicMessagesCountTokens: HTTP_DISPATCH_EDGE,
  geminiGenerateContent: HTTP_DISPATCH_EDGE,
  geminiGenerateContentCountTokens: HTTP_DISPATCH_EDGE,
  openaiCompletions: HTTP_DISPATCH_EDGE,
  openaiEmbeddings: HTTP_DISPATCH_EDGE,
  openaiImagesGenerations: HTTP_DISPATCH_EDGE,
  openaiImagesEdits: HTTP_DISPATCH_EDGE,
  openaiAudioTranscriptions: HTTP_DISPATCH_EDGE,
  cohereV1Rerank: HTTP_DISPATCH_EDGE,
  cohereV2Rerank: HTTP_DISPATCH_EDGE,
  jinaV1Rerank: HTTP_DISPATCH_EDGE,
  voyageV1Rerank: HTTP_DISPATCH_EDGE,
  typesafeSystemOne: HTTP_DISPATCH_EDGE,
  openAiDecisions: HTTP_DISPATCH_EDGE,
  alphaSearch: HTTP_DISPATCH_EDGE,
} as const satisfies Record<DataPlaneHttpTarget, typeof HTTP_DISPATCH_EDGE>;

export const httpDispatch = defineStage({
  name: 'gateway.http-dispatch',
  request: {
    needs: {
      'http.url': required<string>(),
      'http.method': required<string>(),
      'http.headers': required<HttpHeaders>(),
      'http.body': required<Uint8Array | null>(),
      'serve.startedAt': required<number>(),
    },
  },
  into: HTTP_DISPATCH_EDGES,
  async execute(facts, scope) {
    const route = matchDataPlaneHttpRoute(facts['http.method'], facts['http.url']);
    if (route === undefined) {
      throw new Error(`No data-plane HTTP pipeline route matches ${facts['http.method']} ${facts['http.url']}`);
    }
    return await scope.into[route.target](facts);
  },
});
