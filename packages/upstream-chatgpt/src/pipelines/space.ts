import type {
  ChatGPTActiveAccount,
  ChatGPTRequestIdentity,
} from './common/lib/codex-request.ts';
import { defineSpace } from '@floway-dev/pipeline';

export interface ChatGPTResponsesRequestContext {
  readonly identity: ChatGPTRequestIdentity;
  readonly clientMetadata: Record<string, unknown>;
  readonly clientTurnMetadata: Record<string, unknown> | null;
  readonly responsesLite: boolean;
}

export const chatgptAccountSpace = defineSpace<{
  'chatgpt.account': ChatGPTActiveAccount;
  'chatgpt.planType': string;
}>();

export const chatgptResponsesContextSpace = defineSpace<{
  'chatgpt.responsesContext': ChatGPTResponsesRequestContext;
}>();
