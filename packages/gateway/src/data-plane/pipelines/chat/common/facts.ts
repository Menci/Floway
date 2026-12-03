import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayBaseFacts,
  type ChatTargetApi,
  type GatewayBaseRequestFacts,
  type GatewayBaseResponseFacts,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import type { Deferred, FactSpace, Pipeline } from '@floway-dev/pipeline';
import type { UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export type ChatOperation =
  | 'openaiChatCompletions'
  | 'openaiResponses'
  | 'openaiResponsesCompact'
  | 'anthropicMessages'
  | 'anthropicMessagesCountTokens'
  | 'geminiGenerateContent'
  | 'geminiGenerateContentCountTokens'
  | 'openaiCompletions';

export interface OpenAIChatCompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
}

export interface OpenAIResponsesHttpDelivery {
  readonly stream: boolean;
  readonly createdAt: number;
}

export interface OpenAIResponsesWebSocketDelivery {
  readonly createdAt: number;
}

export interface OpenAIResponsesCompactDelivery {
  readonly createdAt: number;
}

export interface AnthropicMessagesDelivery {
  readonly stream: boolean;
}

export interface GeminiGenerateContentDelivery {
  readonly stream: boolean;
}

export interface OpenAICompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
}

export interface ChatBaseExtraRequestFacts {
  readonly 'ws.responseId': string;
  readonly targetApi: ChatTargetApi;
}

export type ChatBaseRequestFacts = GatewayBaseRequestFacts & ChatBaseExtraRequestFacts;
export type ChatBaseResponseFacts = GatewayBaseResponseFacts;

export const chatBaseFacts: FactSpace<
  ChatBaseRequestFacts,
  ChatBaseResponseFacts,
  GatewayServices
> = gatewayBaseFacts.extend<
  ChatBaseExtraRequestFacts,
  object,
  GatewayServices
>();

export type ChatRequestFacts<Op extends ChatOperation> = ChatBaseRequestFacts & {
  readonly payload: UpstreamPayload<Op>;
};

export type ChatDeliveryRequestFacts<Op extends ChatOperation, Delivery> = ChatRequestFacts<Op> & {
  readonly delivery: Delivery;
};

export type ChatResponseFacts<Op extends ChatOperation> = ChatBaseResponseFacts & {
  readonly outcome: UpstreamOutcome<Op>;
};

const makeChatOpSpace = <Op extends ChatOperation>(): FactSpace<
  ChatRequestFacts<Op>,
  ChatResponseFacts<Op>,
  GatewayServices
> =>
  chatBaseFacts.extend<
    { readonly payload: UpstreamPayload<Op> },
    { readonly outcome: UpstreamOutcome<Op> }
  >({
    handles: {
      response: {
        outcome: { stream: true },
      },
    },
  });

export type ChatOperationSpaceMap = {
  readonly [Op in ChatOperation]: FactSpace<
    ChatRequestFacts<Op>,
    ChatResponseFacts<Op>,
    GatewayServices
  >;
};

// Singleton per-operation spaces extending `chatBaseFacts` so `http`, `websocket`,
// `body`, `egress`, and pairwise `translate` edges share exact lineage across
// cross-`into` whole-graph reachability checks without any type casts.
export const chatOperationSpaces: ChatOperationSpaceMap = {
  openaiChatCompletions: makeChatOpSpace<'openaiChatCompletions'>(),
  openaiResponses: makeChatOpSpace<'openaiResponses'>(),
  openaiResponsesCompact: makeChatOpSpace<'openaiResponsesCompact'>(),
  anthropicMessages: makeChatOpSpace<'anthropicMessages'>(),
  anthropicMessagesCountTokens: makeChatOpSpace<'anthropicMessagesCountTokens'>(),
  geminiGenerateContent: makeChatOpSpace<'geminiGenerateContent'>(),
  geminiGenerateContentCountTokens: makeChatOpSpace<'geminiGenerateContentCountTokens'>(),
  openaiCompletions: makeChatOpSpace<'openaiCompletions'>(),
};

export const chatOperationFacts = <Op extends ChatOperation>(
  op: Op,
): FactSpace<ChatRequestFacts<Op>, ChatResponseFacts<Op>, GatewayServices> =>
  chatOperationSpaces[op];

export const chatDeliveryFacts = <Op extends ChatOperation, Delivery>(
  op: Op,
): FactSpace<ChatDeliveryRequestFacts<Op, Delivery>, ChatResponseFacts<Op>, GatewayServices> =>
  chatOperationSpaces[op].extend<{ readonly delivery: Delivery }>();

export const openaiChatCompletionsHttpFacts = chatDeliveryFacts<'openaiChatCompletions', OpenAIChatCompletionsDelivery>('openaiChatCompletions');
export const openaiResponsesHttpFacts = chatDeliveryFacts<'openaiResponses', OpenAIResponsesHttpDelivery>('openaiResponses');
export const openaiResponsesWebSocketFacts = chatDeliveryFacts<'openaiResponses', OpenAIResponsesWebSocketDelivery>('openaiResponses');
export const openaiResponsesCompactHttpFacts = chatDeliveryFacts<'openaiResponsesCompact', OpenAIResponsesCompactDelivery>('openaiResponsesCompact');
export const anthropicMessagesHttpFacts = chatDeliveryFacts<'anthropicMessages', AnthropicMessagesDelivery>('anthropicMessages');
export const geminiGenerateContentHttpFacts = chatDeliveryFacts<'geminiGenerateContent', GeminiGenerateContentDelivery>('geminiGenerateContent');
export const openaiCompletionsHttpFacts = chatDeliveryFacts<'openaiCompletions', OpenAICompletionsDelivery>('openaiCompletions');

export interface ChatBodyEntry<Op extends ChatTargetApi> {
  readonly 'http.headers': HttpHeaders;
  readonly requestedModel: string;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<Op>;
  readonly targetApi?: ChatTargetApi;
}

export interface ChatBodyExit<Op extends ChatTargetApi> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly selectedCandidate?: SelectedCandidate;
  readonly usage?: Deferred<readonly UsageEntry[]>;
}

export type ChatBodyPipeline<Op extends ChatTargetApi> = Pipeline<
  ChatBodyEntry<Op>,
  ChatBodyExit<Op>,
  GatewayServices,
  keyof ChatBodyEntry<Op>,
  keyof ChatBodyExit<Op>
>;

export interface ChatBodyTargets {
  readonly openaiChatCompletions: () => ChatBodyPipeline<'openaiChatCompletions'>;
  readonly openaiResponses: () => ChatBodyPipeline<'openaiResponses'>;
  readonly anthropicMessages: () => ChatBodyPipeline<'anthropicMessages'>;
  readonly geminiGenerateContent: () => ChatBodyPipeline<'geminiGenerateContent'>;
}

export type ChatCountTokensOp = 'anthropicMessagesCountTokens' | 'geminiGenerateContentCountTokens';

export interface ChatCountTokensBodyEntry<Op extends ChatCountTokensOp> {
  readonly 'http.headers': HttpHeaders;
  readonly requestedModel: string;
  readonly candidate: ModelCandidate;
  readonly payload: UpstreamPayload<Op>;
  readonly targetApi?: ChatTargetApi;
}

export interface ChatCountTokensBodyExit<Op extends ChatCountTokensOp> {
  readonly http: HttpResponseFact | null;
  readonly outcome: UpstreamOutcome<Op>;
  readonly selectedCandidate?: SelectedCandidate;
}

export type ChatCountTokensBodyPipeline<Op extends ChatCountTokensOp> = Pipeline<
  ChatCountTokensBodyEntry<Op>,
  ChatCountTokensBodyExit<Op>,
  GatewayServices,
  keyof ChatCountTokensBodyEntry<Op>,
  keyof ChatCountTokensBodyExit<Op>
>;

export interface ChatCountTokensBodyTargets {
  readonly anthropicMessagesCountTokens: () => ChatCountTokensBodyPipeline<'anthropicMessagesCountTokens'>;
  readonly geminiGenerateContentCountTokens: () => ChatCountTokensBodyPipeline<'geminiGenerateContentCountTokens'>;
}
