import type { ModelCandidate } from '../../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewayAuth,
  GatewaySubRequestEntries,
} from '../../../../common/facts.ts';
import type { GatewayServices } from '../../../../common/services.ts';
import type { ProducerScope } from '@floway-dev/pipeline';
import type {
  CanonicalOpenAIResponsesInputItem,
  CanonicalOpenAIResponsesPayload,
  OpenAIResponsesFunctionCallOutputItem,
  OpenAIResponsesFunctionTool,
  OpenAIResponsesHostedTool,
  OpenAIResponsesOutputFunctionCallEx,
  OpenAIResponsesTool,
} from '@floway-dev/protocols/openai-responses';

export interface InterceptedFunctionCall {
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly parsedArguments: Record<string, unknown> | null;
}

export type ServerToolOutputItem = { readonly type: string; readonly id?: string; readonly [key: string]: unknown };

export type ServerToolLifecycleEvent = { readonly type: string; readonly [key: string]: unknown };

export interface ServerToolSlotResult {
  readonly item: ServerToolOutputItem;
  readonly endEvents: readonly ServerToolLifecycleEvent[];
  readonly replayData?: unknown;
}

export type ServerToolHistoryExpansion = (
  | { readonly callSource: 'replay' }
  | { readonly callSource: 'synthesized'; readonly synthesizedCall: { readonly callId: string; readonly arguments: string } }
) & {
  readonly output: OpenAIResponsesFunctionCallOutputItem['output'];
  readonly feedback?: readonly (Extract<CanonicalOpenAIResponsesInputItem, { type: 'message' }> & { role: 'user' })[];
};

export interface ServerToolResultSlot {
  readonly id: string;
  readonly startItem: ServerToolOutputItem;
  readonly startEvents: readonly ServerToolLifecycleEvent[];
  readonly run: (
    producer: ProducerScope<GatewayServices>,
  ) => AsyncGenerator<ServerToolLifecycleEvent, ServerToolSlotResult>;
}

export interface ServerToolLoopState {
  iterationCount: number;
  remainingToolCalls: number | undefined;
}

export interface DispatchedServerToolSlot {
  readonly intercepted: InterceptedFunctionCall;
  readonly slot: ServerToolResultSlot;
  readonly outputIndex: number;
  readonly carrierIndex: number;
  readonly carrierId: string;
}

export type ServerToolDispatcher = (args: {
  readonly intercepted: InterceptedFunctionCall;
  readonly loopState: ServerToolLoopState;
  readonly liveInput: readonly CanonicalOpenAIResponsesInputItem[];
}) => readonly ServerToolResultSlot[];

export interface ServerToolHostedDispatch {
  readonly hostedTypes: readonly string[];
  recognizeHostedTool(raw: OpenAIResponsesTool): OpenAIResponsesHostedTool | undefined;
  buildFunctionTool(canonical: OpenAIResponsesHostedTool, toolName: string): OpenAIResponsesFunctionTool;
  readonly dispatcher: ServerToolDispatcher;
}

export type ServerToolPrepareResult =
  | { readonly type: 'inactive' }
  | {
    readonly type: 'invalid-request';
    readonly message: string;
    readonly param: string | null;
    readonly errorType?: string;
    readonly code?: string | null;
  }
  | {
    readonly type: 'active';
    readonly baseToolName: string;
    readonly expandHistoryItem?: (
      item: CanonicalOpenAIResponsesInputItem,
      replay?: { readonly data: unknown },
    ) => ServerToolHistoryExpansion | undefined;
    readonly hosted?: ServerToolHostedDispatch;
  };

export interface HostedToolRegistrationContext {
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly candidate: ModelCandidate;
  readonly targetApi: ChatTargetApi;
  readonly auth: GatewayAuth;
  readonly scope: ProducerScope<GatewayServices>;
  readonly subRequests: GatewaySubRequestEntries;
}

export type ServerToolRegistration = (
  context: HostedToolRegistrationContext,
) => ServerToolPrepareResult | Promise<ServerToolPrepareResult>;
