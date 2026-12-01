import type { SelectedCandidate, UsageObservation } from '../../../common/facts.ts';
import type { GatewayServices } from '../../../common/services.ts';
import type {
  OpenAIImagesEditsOperationEntry,
  OpenAIImagesEditsOperationExit,
} from '../../../image/openai-images-edits/operation.ts';
import type {
  OpenAIImagesGenerationsOperationEntry,
  OpenAIImagesGenerationsOperationExit,
} from '../../../image/openai-images-generations/operation.ts';
import {
  chatFactsFor,
  type ChatSearchSubRequestEntries,
} from '../../common/facts.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import type { Deferred, Entry } from '@floway-dev/pipeline';
import type { JsonObject } from '@floway-dev/protocols/common';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export interface OpenAIResponsesWebSocketRequestFacts {
  'ws.message': JsonObject;
  'ws.responseId': string;
}

export const openaiResponsesFacts = chatFactsFor<'openaiResponses'>().extend<
  OpenAIResponsesWebSocketRequestFacts,
  object,
  GatewayServices
>();

export interface OpenAIResponsesWebSocketEntryFacts {
  readonly 'http.headers': HttpHeaders;
  readonly 'serve.startedAt': number;
  readonly 'ws.message': JsonObject;
  readonly 'ws.responseId'?: string;
}

export interface OpenAIResponsesWebSocketExitFacts {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<'openaiResponses'>;
  readonly usage?: Deferred<UsageObservation>;
  readonly candidate?: SelectedCandidate;
}

export type OpenAIResponsesWebSocketEntry = Entry<
  OpenAIResponsesWebSocketEntryFacts,
  OpenAIResponsesWebSocketExitFacts,
  GatewayServices
>;

export interface OpenAIResponsesSubRequestEntries extends ChatSearchSubRequestEntries {
  readonly imageGenerations: Entry<
    OpenAIImagesGenerationsOperationEntry,
    OpenAIImagesGenerationsOperationExit,
    GatewayServices
  >;
  readonly imageEdits: Entry<
    OpenAIImagesEditsOperationEntry,
    OpenAIImagesEditsOperationExit,
    GatewayServices
  >;
}
