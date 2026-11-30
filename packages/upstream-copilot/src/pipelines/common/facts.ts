import { defineFacts } from '@floway-dev/pipeline';
import {
  upstreamFactsFor,
  type UpstreamOperation,
  type UpstreamRequestFacts,
  type UpstreamResponseFacts,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface CopilotPrivateRequestFacts {
  'copilot.modelId': string;
}

export interface CopilotPrivateResponseFacts {
  'copilot.dispatched': true;
}

export type CopilotCommonRequestFacts = Pick<
  UpstreamRequestFacts<'openaiEmbeddings'>,
  'http.headers' | 'http.url' | 'http.method' | 'http.body' | 'upstream' | 'model'
> & CopilotPrivateRequestFacts;

export type CopilotCommonResponseFacts = Pick<
  UpstreamResponseFacts<'openaiEmbeddings'>,
  'http' | 'http.error'
> & CopilotPrivateResponseFacts;

export const copilotCommonFacts = defineFacts<
  CopilotCommonRequestFacts,
  CopilotCommonResponseFacts,
  UpstreamServices
>();

export const copilotFactsFor = <Op extends UpstreamOperation>() =>
  upstreamFactsFor<Op>().extend<CopilotPrivateRequestFacts, CopilotPrivateResponseFacts, UpstreamServices>();
