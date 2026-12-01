import type { ChatGPTAccountCredential } from '../../state.ts';
import type { FactSpace } from '@floway-dev/pipeline';
import {
  upstreamOperationFacts,
  type UpstreamOperation,
  type UpstreamRequestFacts,
  type UpstreamResponseFacts,
  type UpstreamServices,
} from '@floway-dev/upstream';

export interface ChatGPTPrivateRequestFacts {
  readonly 'chatgpt.account': ChatGPTAccountCredential;
}

const sharedChatGPTOperationFacts = upstreamOperationFacts<UpstreamOperation>().extend<
  ChatGPTPrivateRequestFacts,
  Record<never, never>
>();

export const chatgptOperationFacts = <Op extends UpstreamOperation>(): FactSpace<
  UpstreamRequestFacts<Op> & ChatGPTPrivateRequestFacts,
  UpstreamResponseFacts<Op>,
  UpstreamServices
> => sharedChatGPTOperationFacts as unknown as FactSpace<
  UpstreamRequestFacts<Op> & ChatGPTPrivateRequestFacts,
  UpstreamResponseFacts<Op>,
  UpstreamServices
>;
