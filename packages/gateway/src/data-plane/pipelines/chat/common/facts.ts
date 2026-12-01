import type { ApiKey } from '../../../../repo/types.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import {
  gatewayBaseFacts,
  gatewayOperationFacts,
  type ChatTargetApi,
  type GatewayAuth,
  type GatewayBaseRequestFacts,
  type GatewayBaseResponseFacts,
  type GatewayRequestFacts,
  type GatewayResponseFacts,
  type SelectedCandidate,
  type UsageEntry,
} from '../../common/facts.ts';
import type { GatewayServices } from '../../common/services.ts';
import type { HttpHeaders, HttpResponseFact } from '@floway-dev/http';
import type { Deferred, FactSpace, Pipeline } from '@floway-dev/pipeline';
import type { UpstreamOperation, UpstreamOutcome, UpstreamPayload } from '@floway-dev/upstream';

export interface OpenAIChatCompletionsDelivery {
  readonly stream: boolean;
  readonly includeUsageChunk: boolean;
  readonly expectedChoices: number;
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

export type OpenAIResponsesStatePolicy = Pick<ApiKey, 'id' | 'openaiResponsesRetentionSeconds'>;

// Connection-local WebSocket session backing for OpenAI Responses turns.
// Carried solely on the optional `'ws.session'` request fact so WebSocket
// warmup and stateful persistence inspect request facts without a mutable
// per-run store shuttle on `GatewayServices`.
export interface OpenAIResponsesWsSession<Store = unknown> {
  createStore(apiKey: OpenAIResponsesStatePolicy, requestStartedAt: number, store: boolean | undefined): Store;
  evictSnapshot(apiKeyId: string, id: string): void;
  commitInterruptedSnapshot(responseId: string, outputItemIds: readonly string[]): Promise<void>;
}

export interface ChatExtraRequestFacts {
  readonly 'ws.responseId': string;
  readonly 'ws.session': OpenAIResponsesWsSession;
  readonly targetApi: ChatTargetApi;
}

export type ChatBaseRequestFacts = GatewayBaseRequestFacts & ChatExtraRequestFacts;
export type ChatBaseResponseFacts = GatewayBaseResponseFacts;

export type ChatRequestFacts<
  Op extends UpstreamOperation,
  Delivery = never,
> = GatewayRequestFacts<Op> & ChatExtraRequestFacts & {
  readonly delivery: Delivery;
};

export type ChatResponseFacts<Op extends UpstreamOperation> = GatewayResponseFacts<Op>;

export const chatBaseFacts: FactSpace<
  ChatBaseRequestFacts,
  ChatBaseResponseFacts,
  GatewayServices
> = gatewayBaseFacts.extend<ChatExtraRequestFacts, object, GatewayServices>();

const sharedChatOperationFacts = gatewayOperationFacts<UpstreamOperation>().extend<
  ChatExtraRequestFacts & { readonly delivery: unknown },
  object,
  GatewayServices
>();

export const chatOperationFacts = <
  Op extends UpstreamOperation,
  Delivery = never,
>(): FactSpace<
  ChatRequestFacts<Op, Delivery>,
  ChatResponseFacts<Op>,
  GatewayServices
> => sharedChatOperationFacts as unknown as FactSpace<
  ChatRequestFacts<Op, Delivery>,
  ChatResponseFacts<Op>,
  GatewayServices
>;

export interface ChatBodyEntry<Op extends ChatTargetApi> {
  readonly 'http.headers': HttpHeaders;
  readonly auth: GatewayAuth;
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
  readonly auth: GatewayAuth;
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
