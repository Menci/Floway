import { jsonrepair } from 'jsonrepair';

import { createImageGenerationServerTool } from './hosted-tools/image-generation.ts';
import { createWebSearchServerTool } from './hosted-tools/web-search.ts';
import { mergeUsageObservations } from '../../../../../dump/selected-usage.ts';
import type { UsageObservation } from '../../../common/facts.ts';
import { openaiInternalErrorPayload } from '../../../common/lib/errors.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import type { GatewayServices } from '../../../common/services.ts';
import { chatFactsFor } from '../../common/facts.ts';
import { openAIResponsesProtocolError } from '../lib/errors.ts';
import type { OpenAIResponsesSubRequestEntries } from '../lib/facts.ts';
import { openAIResponsesFailureEvents, openAIResponsesStreamErrorPayload } from '../lib/stream-error.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import {
  optional,
  required,
  type Deferred,
  type HostScope,
  type ManagedStream,
  type Result,
} from '@floway-dev/pipeline';
import { eventFrame, isJsonObject, type ProtocolFrame } from '@floway-dev/protocols/common';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesAssistantInputItem,
  isOpenAIResponsesTerminalEvent,
  toOpenAIResponsesInputItems,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesFunctionCallOutputItem,
  type OpenAIResponsesFunctionTool,
  type OpenAIResponsesHostedTool,
  type OpenAIResponsesOutputFunctionCallEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
  type OpenAIResponsesTool,
  type OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';
import type { SidecarCodec } from '@floway-dev/translate';
import {
  toInternalDebugError,
  type ChatTargetApi,
  type ProtocolError,
  type ProtocolStreamError,
  type UpstreamModelSnapshot,
  type UpstreamOutcome,
} from '@floway-dev/upstream';

export interface HostedToolRequest {
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly model: UpstreamModelSnapshot;
  readonly target: ChatTargetApi;
}

export interface HostedToolPreparation {
  readonly signal: AbortSignal;
  readonly services: Readonly<GatewayServices>;
}

export interface HostedToolScope extends HostedToolPreparation, HostScope {}

export interface HostedToolContext {
  readonly facts: HostedToolRequest;
  readonly scope: HostedToolScope;
}

const MAX_HOSTED_TOOL_BUFFER_BYTES = 64 * 1024 * 1024;
const encoder = new TextEncoder();
const retainedBytesOf = (value: unknown): number => encoder.encode(JSON.stringify(value)).byteLength;

const createHostedBufferBudget = () => {
  let retainedBytes = 0;
  return {
    retain(value: unknown): number {
      const bytes = retainedBytesOf(value);
      if (retainedBytes + bytes > MAX_HOSTED_TOOL_BUFFER_BYTES) {
        throw new RangeError(`OpenAI Responses hosted tool buffer exceeds the ${MAX_HOSTED_TOOL_BUFFER_BYTES}-byte limit`);
      }
      retainedBytes += bytes;
      return bytes;
    },
    release(bytes: number): void {
      retainedBytes -= bytes;
    },
  };
};

export interface MergeUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens: number };
  output_tokens_details?: { reasoning_tokens: number };
}

export interface MergeState {
  sequenceNumber: number;
  outputIndex: number;
  accumulatedOutput: Map<number, OpenAIResponsesOutputItemEx>;
  outputBytes: number;
  accumulatedUsage: MergeUsage;
  lastSeenModel: string | null;
  synthesizedResponseId: string;
  upstreamResponseSnapshot: OpenAIResponsesResultEx | undefined;
}

export interface InterceptedFunctionCall {
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly parsedArguments: Record<string, unknown> | null;
}

export interface ServerToolSlotResult {
  readonly item: ServerToolOutputItem;
  readonly endEvents: ServerToolLifecycleEvent[];
  readonly replayData?: unknown;
}

export type HostedToolFailure = ProtocolError | { readonly kind: 'abort'; readonly cause: unknown };

interface OpenAIResponsesHostedToolCallPayload {
  readonly v: 1;
  readonly type: string;
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly data?: unknown;
}

const SERVER_TOOL_REPLAY_VERSION = 1;

export type ServerToolHistoryExpansion = (
  | { readonly callSource: 'replay' }
  | { readonly callSource: 'synthesized'; readonly synthesizedCall: { readonly callId: string; readonly arguments: string } }
) & {
  readonly output: OpenAIResponsesFunctionCallOutputItem['output'];
  readonly feedback?: Array<Extract<CanonicalOpenAIResponsesInputItem, { type: 'message' }> & { role: 'user' }>;
};

export interface ServerToolResultSlot {
  readonly id: string;
  readonly startItem: ServerToolOutputItem;
  readonly startEvents: readonly ServerToolLifecycleEvent[];
  readonly run: () => AsyncGenerator<
    ServerToolLifecycleEvent,
    ServerToolSlotResult | { readonly failure: HostedToolFailure }
  >;
}

export type ServerToolOutputItem = { readonly type: string; readonly id?: string; readonly [key: string]: unknown };
export type ServerToolLifecycleEvent = { readonly type: string; readonly [key: string]: unknown };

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
  readonly release: () => void;
}

export type ServerToolDispatcher = (args: {
  readonly intercepted: InterceptedFunctionCall;
  readonly loopState: ServerToolLoopState;
}) => ServerToolResultSlot[];

export interface ServerToolHostedDispatch {
  readonly hostedTypes: readonly string[];
  recognizeHostedTool(raw: OpenAIResponsesTool): OpenAIResponsesHostedTool | undefined;
  buildFunctionTool(canonical: OpenAIResponsesHostedTool, toolName: string): OpenAIResponsesFunctionTool;
  readonly dispatcher: (args: Parameters<ServerToolDispatcher>[0], context: HostedToolContext) => ServerToolResultSlot[];
}

export type ServerToolPrepareResult =
  | { readonly type: 'inactive' }
  | { readonly type: 'abort'; readonly cause: unknown }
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

export type ServerToolRegistration = (
  facts: HostedToolRequest,
  scope: HostedToolPreparation,
) => ServerToolPrepareResult | Promise<ServerToolPrepareResult>;

type ActiveServerTool = Extract<ServerToolPrepareResult, { type: 'active' }> & {
  readonly toolName: string;
  readonly canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
  readonly originalToolChoice: Exclude<OpenAIResponsesToolChoice, string> | undefined;
};

export type UpstreamTerminal =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly response: OpenAIResponsesResultEx }
  | { readonly kind: 'incomplete'; readonly response: OpenAIResponsesResultEx }
  | { readonly kind: 'error'; readonly event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> }
  | { readonly kind: 'bare-error-pre-shell'; readonly error: OpenAIResponsesErrorEx };

export interface TurnSummary {
  readonly dispatchedSlots: DispatchedServerToolSlot[];
  readonly sawServerToolCall: boolean;
  readonly sawClientToolCall: boolean;
  readonly turnUsage: MergeUsage;
  readonly terminalStatus: UpstreamTerminal;
  readonly errorEvent?: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>;
}

export const createMergeState = (): MergeState => ({
  sequenceNumber: 0,
  outputIndex: 0,
  accumulatedOutput: new Map(),
  outputBytes: 0,
  accumulatedUsage: {},
  lastSeenModel: null,
  synthesizedResponseId: `resp_shim_${crypto.randomUUID().replace(/-/g, '')}`,
  upstreamResponseSnapshot: undefined,
});

const recordOutput = (state: MergeState, index: number, item: OpenAIResponsesOutputItemEx): void => {
  const previous = state.accumulatedOutput.get(index);
  const bytes = retainedBytesOf(item);
  state.outputBytes += bytes - (previous === undefined ? 0 : retainedBytesOf(previous));
  if (state.outputBytes > MAX_HOSTED_TOOL_BUFFER_BYTES) {
    throw new RangeError(`OpenAI Responses hosted tool history exceeds the ${MAX_HOSTED_TOOL_BUFFER_BYTES}-byte limit`);
  }
  state.accumulatedOutput.set(index, item);
};

const recordSnapshot = (state: MergeState, response: OpenAIResponsesResultEx): void => {
  const snapshot = { ...response, output: [] };
  if (retainedBytesOf(snapshot) > MAX_HOSTED_TOOL_BUFFER_BYTES) {
    throw new RangeError(`OpenAI Responses hosted tool response metadata exceeds the ${MAX_HOSTED_TOOL_BUFFER_BYTES}-byte limit`);
  }
  state.upstreamResponseSnapshot = snapshot;
};

export const materializeAccumulatedOutput = (state: MergeState): OpenAIResponsesOutputItemEx[] =>
  [...state.accumulatedOutput.keys()].toSorted((a, b) => a - b).map(k => state.accumulatedOutput.get(k)!);

export const sumUsage = (a: MergeUsage, b: MergeUsage): MergeUsage => {
  const out: MergeUsage = {};
  const sumScalar = (key: 'input_tokens' | 'output_tokens' | 'total_tokens'): void => {
    if (a[key] !== undefined || b[key] !== undefined) out[key] = (a[key] ?? 0) + (b[key] ?? 0);
  };
  sumScalar('input_tokens');
  sumScalar('output_tokens');
  sumScalar('total_tokens');
  if (a.input_tokens_details !== undefined || b.input_tokens_details !== undefined) {
    out.input_tokens_details = {
      cached_tokens: (a.input_tokens_details?.cached_tokens ?? 0) + (b.input_tokens_details?.cached_tokens ?? 0),
    };
  }
  if (a.output_tokens_details !== undefined || b.output_tokens_details !== undefined) {
    out.output_tokens_details = {
      reasoning_tokens: (a.output_tokens_details?.reasoning_tokens ?? 0) + (b.output_tokens_details?.reasoning_tokens ?? 0),
    };
  }
  return out;
};

const usageForWire = (state: MergeState): NonNullable<OpenAIResponsesResultEx['usage']> | undefined => {
  const u = state.accumulatedUsage;
  if (
    u.input_tokens === undefined
    && u.output_tokens === undefined
    && u.total_tokens === undefined
    && u.input_tokens_details === undefined
    && u.output_tokens_details === undefined
  ) {
    return undefined;
  }
  return {
    input_tokens: u.input_tokens ?? 0,
    output_tokens: u.output_tokens ?? 0,
    total_tokens: u.total_tokens ?? 0,
    ...(u.input_tokens_details !== undefined ? { input_tokens_details: u.input_tokens_details } : {}),
    ...(u.output_tokens_details !== undefined ? { output_tokens_details: u.output_tokens_details } : {}),
  };
};

const usageOf = (usage: OpenAIResponsesResultEx['usage']): MergeUsage => {
  if (usage == null) return {};
  const out: MergeUsage = {};
  if (usage.input_tokens !== undefined) out.input_tokens = usage.input_tokens;
  if (usage.output_tokens !== undefined) out.output_tokens = usage.output_tokens;
  if (usage.total_tokens !== undefined) out.total_tokens = usage.total_tokens;
  if (usage.input_tokens_details !== undefined) out.input_tokens_details = usage.input_tokens_details;
  if (usage.output_tokens_details !== undefined) out.output_tokens_details = usage.output_tokens_details;
  return out;
};

const rewriteHostedToolChoice = (
  toolChoice: OpenAIResponsesToolChoice | null,
  active: readonly ActiveServerTool[],
): OpenAIResponsesToolChoice | null => {
  if (toolChoice == null || typeof toolChoice === 'string') return toolChoice;
  if (toolChoice.type === 'allowed_tools' && Array.isArray(toolChoice.tools)) {
    const tools = toolChoice.tools.map(selector => {
      if (
        typeof selector !== 'object'
        || selector === null
        || typeof selector.type !== 'string'
        || selector.namespace !== undefined
      ) {
        return selector;
      }
      const type = selector.type;
      const entry = active.find(candidate => candidate.hosted?.hostedTypes.includes(type));
      return entry === undefined ? selector : { ...selector, type: 'function', name: entry.toolName };
    });
    return tools.some((tool, index) => tool !== toolChoice.tools[index]) ? { ...toolChoice, tools } : toolChoice;
  }
  for (const entry of active) {
    if (entry.hosted === undefined) continue;
    if (entry.hosted.hostedTypes.includes(toolChoice.type)) return { type: 'function', name: entry.toolName };
  }
  return toolChoice;
};

const hostedToolChoiceToRestore = (
  choice: OpenAIResponsesToolChoice | null | undefined,
  hosted: ServerToolHostedDispatch | undefined,
  toolName: string,
): Exclude<OpenAIResponsesToolChoice, string> | undefined => {
  if (hosted === undefined || typeof choice !== 'object' || choice === null) return undefined;
  if (hosted.hostedTypes.includes(choice.type)) return choice;
  if (choice.type !== 'allowed_tools' || !Array.isArray(choice.tools)) return undefined;

  const selectsHostedTool = choice.tools.some(selector => {
    if (typeof selector?.type !== 'string' || selector.namespace !== undefined) return false;
    if (hosted.hostedTypes.includes(selector.type)) return true;
    return choice.mode === 'required' && selector.type === 'function' && selector.name === toolName;
  });
  return selectsHostedTool ? choice : undefined;
};

const isForcedServerToolChoice = (
  choice: OpenAIResponsesToolChoice | null | undefined,
  dispatchers: ReadonlyMap<string, unknown>,
): boolean => {
  if (choice === 'required') return true;
  if (typeof choice !== 'object' || choice === null) return false;
  if (choice.type === 'function') return dispatchers.has(choice.name);
  if (choice.type !== 'allowed_tools' || choice.mode !== 'required' || !Array.isArray(choice.tools)) return false;
  return choice.tools.some(
    selector =>
      selector?.type === 'function'
      && selector.namespace === undefined
      && typeof selector.name === 'string'
      && dispatchers.has(selector.name),
  );
};

const restoreEchoedToolChoice = (
  toolChoice: OpenAIResponsesToolChoice | null | undefined,
  active: readonly ActiveServerTool[],
): OpenAIResponsesToolChoice | null | undefined => {
  for (const entry of active) {
    if (entry.originalToolChoice !== undefined) return entry.originalToolChoice;
  }
  return toolChoice;
};

const restoreEchoedTools = (
  tools: readonly OpenAIResponsesTool[] | undefined,
  active: readonly ActiveServerTool[],
): OpenAIResponsesTool[] | undefined => {
  if (tools === undefined) return undefined;
  return tools.map(tool => {
    if (tool.type !== 'function' || ('namespace' in tool && tool.namespace !== undefined)) return tool;
    for (const entry of active) {
      if (entry.canonicalHostedTool !== undefined && tool.name === entry.toolName) {
        return entry.canonicalHostedTool;
      }
    }
    return tool;
  });
};

export const resolveServerToolName = (
  baseName: string,
  tools: readonly OpenAIResponsesTool[],
  input: readonly CanonicalOpenAIResponsesInputItem[] = [],
  choice?: OpenAIResponsesToolChoice | null,
): string => {
  const MAX_NAME_RESOLUTION_ATTEMPTS = 1000;
  const taken = new Set<string>();
  const reserveTools = (inventory: readonly OpenAIResponsesTool[]): void => {
    for (const tool of inventory) {
      if (tool.type === 'function' || tool.type === 'custom') taken.add(tool.name);
      else if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
        for (const child of tool.tools) {
          if (typeof child === 'object' && child !== null && (child.type === 'function' || child.type === 'custom')) {
            taken.add(child.name);
          }
        }
      }
    }
  };
  reserveTools(tools);
  for (const item of input) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') taken.add(item.name);
    else if ((item.type === 'tool_search_output' || item.type === 'additional_tools') && Array.isArray(item.tools)) {
      reserveTools(item.tools);
    }
  }
  if (typeof choice === 'object' && choice !== null) {
    const selectors = choice.type === 'allowed_tools' ? (Array.isArray(choice.tools) ? choice.tools : []) : [choice];
    for (const selector of selectors) {
      if (
        typeof selector === 'object'
        && selector !== null
        && (selector.type === 'function' || selector.type === 'custom')
        && typeof selector.name === 'string'
      ) {
        const selectsHelper = selector.type === 'function'
          && selector.name === baseName
          && (!('namespace' in selector) || selector.namespace === undefined);
        if (!selectsHelper) taken.add(selector.name);
      }
    }
  }
  if (!taken.has(baseName)) return baseName;
  for (let i = 2; i <= MAX_NAME_RESOLUTION_ATTEMPTS; i++) {
    const candidate = `${baseName}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`Unable to resolve a free server tool function name for ${baseName} within ${MAX_NAME_RESOLUTION_ATTEMPTS} attempts`);
};

const historicalClientCallableUsesName = (
  name: string,
  input: readonly CanonicalOpenAIResponsesInputItem[],
): boolean =>
  input.some(item => {
    if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
      return Array.isArray(item.tools) && item.tools.some(
        tool =>
          tool != null
          && (tool.type === 'function' || tool.type === 'custom')
          && tool.name === name
          && (!('namespace' in tool) || tool.namespace === undefined),
      );
    }
    return (item.type === 'function_call' || item.type === 'custom_tool_call')
      && item.namespace === undefined
      && item.name === name;
  });

const rewriteToolsForHostedShim = (
  tools: readonly OpenAIResponsesTool[],
  hosted: ServerToolHostedDispatch,
  toolName: string,
): { readonly rewritten: OpenAIResponsesTool[]; readonly canonicalHostedTool: OpenAIResponsesHostedTool } => {
  const rewritten: OpenAIResponsesTool[] = [];
  let canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
  let replacementIndex = -1;
  for (const raw of tools) {
    const canonical = hosted.recognizeHostedTool(raw);
    if (canonical === undefined) {
      rewritten.push(raw);
      continue;
    }
    if (replacementIndex === -1) {
      replacementIndex = rewritten.length;
      rewritten.push(raw);
    }
    canonicalHostedTool = canonical;
  }
  if (canonicalHostedTool === undefined) {
    throw new Error('Hosted server-tool registration did not match any request tool');
  }
  rewritten[replacementIndex] = hosted.buildFunctionTool(canonicalHostedTool, toolName);
  return { rewritten, canonicalHostedTool };
};

const rewriteHostedDeclarations = (
  payload: CanonicalOpenAIResponsesPayload,
  hosted: ServerToolHostedDispatch,
  toolName: string,
): {
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly canonicalTopLevelHostedTool: OpenAIResponsesHostedTool | undefined;
} => {
  let canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
  const rewrite = (tools: OpenAIResponsesTool[]): OpenAIResponsesTool[] => {
    if (!tools.some(tool => hosted.recognizeHostedTool(tool) !== undefined)) return tools;
    const result = rewriteToolsForHostedShim(tools, hosted, toolName);
    canonicalHostedTool = result.canonicalHostedTool;
    return result.rewritten;
  };
  const tools = Array.isArray(payload.tools) ? rewrite(payload.tools) : undefined;
  const canonicalTopLevelHostedTool = canonicalHostedTool;
  const input = payload.input.map(item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const rewritten = rewrite(item.tools);
    return rewritten === item.tools ? item : { ...item, tools: rewritten };
  });
  if (canonicalHostedTool === undefined) {
    throw new Error('Hosted server-tool registration did not match any request tool');
  }
  return {
    payload: { ...payload, ...(tools === undefined ? {} : { tools }), input },
    canonicalTopLevelHostedTool,
  };
};

export const parseServerToolArguments = (argumentsJson: string): Record<string, unknown> | null => {
  if (argumentsJson === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonrepair(argumentsJson));
  } catch {
    return null;
  }
  return isJsonObject(parsed) ? parsed : null;
};

const syntheticPrologueResponse = (
  state: MergeState,
  id: string,
  model: string,
  active: readonly ActiveServerTool[],
  status: 'queued' | 'in_progress',
): OpenAIResponsesResultEx => {
  if (state.upstreamResponseSnapshot === undefined) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses prologue envelope before an upstream response snapshot is captured.');
  }
  const snapshot = state.upstreamResponseSnapshot;
  const restoredTools = restoreEchoedTools(snapshot.tools, active);
  const restoredToolChoice = restoreEchoedToolChoice(snapshot.tool_choice, active);
  return {
    ...snapshot,
    id,
    object: 'response',
    model,
    output: [],
    status,
    error: null,
    incomplete_details: null,
    ...(restoredTools !== undefined ? { tools: restoredTools } : {}),
    ...(restoredToolChoice !== undefined ? { tool_choice: restoredToolChoice } : {}),
  };
};

const rewriteOutputIndex = (
  event: OpenAIResponsesStreamEventEx,
  openItems: Map<number, number>,
  openItemIds: Map<number, string>,
  merge: MergeState,
): OpenAIResponsesStreamEventEx | null => {
  if (!('output_index' in event) || typeof event.output_index !== 'number') return null;
  let downstreamIndex = openItems.get(event.output_index);
  if (downstreamIndex === undefined) {
    downstreamIndex = merge.outputIndex++;
    openItems.set(event.output_index, downstreamIndex);
  }
  const downstreamItemId = openItemIds.get(event.output_index);
  const hasItemId = 'item_id' in event && typeof event.item_id === 'string';
  return {
    ...event,
    output_index: downstreamIndex,
    ...(hasItemId && downstreamItemId !== undefined ? { item_id: downstreamItemId } : {}),
  };
};

const captureTerminalEvent = (
  event: OpenAIResponsesStreamEventEx,
  merge: MergeState,
): { readonly status: UpstreamTerminal; readonly usage: MergeUsage } | null => {
  if (event.type === 'response.completed') {
    recordSnapshot(merge, event.response);
    return { status: { kind: 'completed' }, usage: usageOf(event.response.usage) };
  }
  if (event.type === 'response.failed') {
    if (merge.lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
      merge.lastSeenModel = event.response.model;
    }
    recordSnapshot(merge, event.response);
    return { status: { kind: 'failed', response: event.response }, usage: usageOf(event.response.usage) };
  }
  if (event.type === 'response.incomplete') {
    if (merge.lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
      merge.lastSeenModel = event.response.model;
    }
    recordSnapshot(merge, event.response);
    return { status: { kind: 'incomplete', response: event.response }, usage: usageOf(event.response.usage) };
  }
  return null;
};

const stampServerToolEvent = (
  merge: MergeState,
  outputIndex: number,
  itemId: string,
  event: ServerToolLifecycleEvent,
): ProtocolFrame<OpenAIResponsesStreamEventEx> =>
  eventFrame({
    ...event,
    output_index: outputIndex,
    item_id: itemId,
    sequence_number: merge.sequenceNumber++,
  } as OpenAIResponsesStreamEventEx);

const attachServerToolItemId = (item: ServerToolOutputItem, id: string): OpenAIResponsesOutputItemEx =>
  ({ ...item, id }) as OpenAIResponsesOutputItemEx;

const serverToolStartFrames = (
  merge: MergeState,
  outputIndex: number,
  slot: ServerToolResultSlot,
): ProtocolFrame<OpenAIResponsesStreamEventEx>[] => [
  eventFrame({
    type: 'response.output_item.added',
    output_index: outputIndex,
    item: attachServerToolItemId(slot.startItem, slot.id),
    sequence_number: merge.sequenceNumber++,
  }),
  ...slot.startEvents.map(event => stampServerToolEvent(merge, outputIndex, slot.id, event)),
];

const serverToolEndFrames = (
  merge: MergeState,
  outputIndex: number,
  slot: ServerToolResultSlot,
  result: ServerToolSlotResult,
): ProtocolFrame<OpenAIResponsesStreamEventEx>[] => {
  const item = attachServerToolItemId(result.item, slot.id);
  const frames: ProtocolFrame<OpenAIResponsesStreamEventEx>[] = [
    ...result.endEvents.map(event => stampServerToolEvent(merge, outputIndex, slot.id, event)),
    eventFrame<OpenAIResponsesStreamEventEx>({
      type: 'response.output_item.done',
      output_index: outputIndex,
      item,
      sequence_number: merge.sequenceNumber++,
    }),
  ];
  recordOutput(merge, outputIndex, item);
  return frames;
};

const isCallBatchItem = (item: CanonicalOpenAIResponsesInputItem): boolean =>
  item.type === 'function_call' || item.type === 'custom_tool_call';

const parseHostedToolReplayPayload = (value: unknown): OpenAIResponsesHostedToolCallPayload => {
  if (
    !isJsonObject(value)
    || value.v !== SERVER_TOOL_REPLAY_VERSION
    || typeof value.type !== 'string'
    || !isJsonObject(value.functionCall)
    || value.functionCall.type !== 'function_call'
    || typeof value.functionCall.call_id !== 'string'
    || typeof value.functionCall.name !== 'string'
    || typeof value.functionCall.arguments !== 'string'
  ) {
    throw new TypeError('Invalid hosted-tool replay data');
  }
  const fc = value.functionCall;
  if (
    fc.type !== 'function_call'
    || typeof fc.call_id !== 'string'
    || typeof fc.name !== 'string'
    || typeof fc.arguments !== 'string'
  ) {
    throw new TypeError('Invalid hosted-tool replay data');
  }
  const status = fc.status === 'in_progress' || fc.status === 'incomplete' ? fc.status : 'completed';
  const functionCall: OpenAIResponsesOutputFunctionCallEx = {
    ...fc,
    type: 'function_call',
    call_id: fc.call_id,
    name: fc.name,
    arguments: fc.arguments,
    status,
  };
  return {
    v: 1,
    type: value.type,
    functionCall,
    ...(value.data === undefined ? {} : { data: value.data }),
  };
};

const expandServerToolHistory = async (
  items: CanonicalOpenAIResponsesInputItem[],
  active: readonly ActiveServerTool[],
  codec: SidecarCodec,
): Promise<CanonicalOpenAIResponsesInputItem[]> => {
  const result: CanonicalOpenAIResponsesInputItem[] = [];
  for (let start = 0; start < items.length;) {
    const startItem = items[start]!;
    if (!isOpenAIResponsesAssistantInputItem(startItem)) {
      result.push(startItem);
      start++;
      continue;
    }
    let end = start + 1;
    while (end < items.length && isOpenAIResponsesAssistantInputItem(items[end]!)) end++;
    const turn = items.slice(start, end);
    start = end;

    const decoded = await Promise.all(
      turn.flatMap(item =>
        item.type === 'reasoning' && typeof item.encrypted_content === 'string'
          ? [codec.decode(item.encrypted_content)]
          : []),
    );
    const replays: OpenAIResponsesHostedToolCallPayload[] = [];
    const content: CanonicalOpenAIResponsesInputItem[] = [];
    let decodedIndex = 0;
    for (const item of turn) {
      const value = item.type === 'reasoning' && typeof item.encrypted_content === 'string'
        ? decoded[decodedIndex++]
        : undefined;
      if (value === undefined) {
        content.push(item);
        continue;
      }
      replays.push(parseHostedToolReplayPayload(value));
    }

    const feedback: CanonicalOpenAIResponsesInputItem[] = [];
    let carrierIndex = 0;
    for (const item of content) {
      const candidate = replays[carrierIndex];
      const replay = candidate?.type === item.type ? candidate : undefined;
      if (candidate !== undefined && replay !== undefined) carrierIndex++;
      const toolReplay = replay === undefined ? undefined : { data: replay.data };
      let ownedExpansion: { readonly toolName: string; readonly expansion: ServerToolHistoryExpansion } | undefined;
      for (const entry of active) {
        const expansion = entry.expandHistoryItem?.(item, toolReplay);
        if (expansion !== undefined) {
          ownedExpansion = { toolName: entry.toolName, expansion };
          break;
        }
      }
      if (ownedExpansion !== undefined) {
        const { toolName, expansion } = ownedExpansion;
        let functionCall: OpenAIResponsesOutputFunctionCallEx;
        if (expansion.callSource === 'replay') {
          if (replay === undefined) throw new TypeError('Hosted-tool history expansion matched an absent replay');
          functionCall = replay.functionCall;
        } else {
          functionCall = {
            type: 'function_call',
            call_id: expansion.synthesizedCall.callId,
            name: toolName,
            arguments: expansion.synthesizedCall.arguments,
            status: 'completed',
          };
        }
        result.push(functionCall);
        feedback.push(
          { type: 'function_call_output', call_id: functionCall.call_id, output: expansion.output },
          ...(expansion.feedback ?? []),
        );
        continue;
      }
      if (!isCallBatchItem(item)) {
        result.push(...feedback);
        feedback.length = 0;
      }
      result.push(item);
    }
    result.push(...feedback);
  }
  return result;
};

const deferHostedCallBatch = async function* (
  frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>,
  dispatchers: ReadonlyMap<string, ServerToolDispatcher>,
  budget: ReturnType<typeof createHostedBufferBudget>,
): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
  let deferring = false;
  const deferredIndexes = new Set<number>();
  const pending = new Map<
    number,
    Array<{ readonly frame: ProtocolFrame<OpenAIResponsesStreamEventEx>; readonly bytes: number } | undefined>
  >();
  const flush = function* () {
    for (const [index, batch] of pending) {
      pending.delete(index);
      for (let offset = 0; offset < batch.length; offset++) {
        const entry = batch[offset]!;
        batch[offset] = undefined;
        budget.release(entry.bytes);
        yield entry.frame;
      }
    }
  };
  for await (const frame of frames) {
    if (frame.type === 'done' || isOpenAIResponsesTerminalEvent(frame.event) || frame.event.type === 'error') {
      yield* flush();
      yield frame;
      continue;
    }
    const event = frame.event;
    if (event.type === 'response.output_item.added') {
      if (event.item.type === 'function_call' && event.item.namespace === undefined && dispatchers.has(event.item.name)) {
        deferring = true;
      }
      if (deferring && (event.item.type === 'function_call' || event.item.type === 'custom_tool_call')) {
        deferredIndexes.add(event.output_index);
      }
    }
    if ('output_index' in event && typeof event.output_index === 'number' && deferredIndexes.has(event.output_index)) {
      const batch = pending.get(event.output_index) ?? [];
      batch.push({ frame, bytes: budget.retain(event) });
      pending.set(event.output_index, batch);
    } else {
      yield frame;
    }
  }
  yield* flush();
};

export const consumeTurnStreaming = async function* (
  frames: AsyncIterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>,
  merge: MergeState,
  isFirstTurn: boolean,
  dispatchers: ReadonlyMap<string, ServerToolDispatcher>,
  loopState: ServerToolLoopState,
  active: readonly ActiveServerTool[],
): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>, TurnSummary> {
  const dispatchedSlots: DispatchedServerToolSlot[] = [];
  let sawServerToolCall = false;
  let sawClientToolCall = false;
  let turnUsage: MergeUsage = {};
  let terminalStatus: UpstreamTerminal | undefined;
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;

  const openItems = new Map<number, number>();
  const openItemIds = new Map<number, string>();
  const budget = createHostedBufferBudget();
  const interceptedByUpstreamIndex = new Map<number, {
    readonly addedItem: OpenAIResponsesOutputFunctionCallEx;
    readonly reservedOutputIndex: number;
    readonly bufferedEvents: OpenAIResponsesStreamEventEx[];
    retainedBytes: number;
  }>();

  const ensureModel = (): string => {
    if (merge.lastSeenModel === null) {
      throw new Error('Server-tool shim cannot synthesize an OpenAI Responses envelope because upstream `response.created` did not report a `model` field.');
    }
    return merge.lastSeenModel;
  };

  const stamp = (event: OpenAIResponsesStreamEventEx): ProtocolFrame<OpenAIResponsesStreamEventEx> =>
    eventFrame({
      ...event,
      sequence_number: merge.sequenceNumber++,
    });

  for await (const frame of deferHostedCallBatch(frames, dispatchers, budget)) {
    if (frame.type !== 'event') {
      yield frame;
      continue;
    }
    const event = frame.event;

    if (event.type === 'response.queued' || event.type === 'response.created') {
      const reportedModel = event.response.model;
      if (typeof reportedModel === 'string' && reportedModel.length > 0) merge.lastSeenModel = reportedModel;
      recordSnapshot(merge, event.response);
      ensureModel();
      if (isFirstTurn) {
        const status = event.type === 'response.queued' ? 'queued' : 'in_progress';
        yield stamp({
          type: event.type,
          response: syntheticPrologueResponse(merge, merge.synthesizedResponseId, ensureModel(), active, status),
        });
      }
      continue;
    }

    if (event.type === 'response.in_progress') {
      if (isFirstTurn) {
        yield stamp({
          type: 'response.in_progress',
          response: syntheticPrologueResponse(merge, merge.synthesizedResponseId, ensureModel(), active, 'in_progress'),
        });
      }
      continue;
    }

    if (event.type === 'error') {
      errorEvent = event;
      yield stamp(event);
      continue;
    }

    const terminal = captureTerminalEvent(event, merge);
    if (terminal !== null) {
      terminalStatus = terminal.status;
      turnUsage = terminal.usage;
      continue;
    }

    if (event.type === 'response.output_item.added') {
      const upstreamIndex = event.output_index;
      const item = event.item;
      if (item.type === 'function_call' && dispatchers.has(item.name)) {
        interceptedByUpstreamIndex.set(upstreamIndex, {
          addedItem: item,
          reservedOutputIndex: merge.outputIndex++,
          bufferedEvents: [],
          retainedBytes: budget.retain(item),
        });
        continue;
      }

      if (item.type === 'function_call' || item.type === 'custom_tool_call') sawClientToolCall = true;

      const downstreamIndex = merge.outputIndex++;
      openItems.set(upstreamIndex, downstreamIndex);
      const wireItemId = 'id' in item ? item.id : undefined;
      const itemId = typeof wireItemId === 'string' && wireItemId.length > 0
        ? wireItemId
        : item.type === 'message'
          ? createRandomOpenAIResponsesItemId('message')
          : undefined;
      if (itemId !== undefined) openItemIds.set(upstreamIndex, itemId);
      const nextItem: OpenAIResponsesOutputItemEx = itemId !== undefined && wireItemId !== itemId
        ? { ...item, id: itemId }
        : item;
      yield stamp({
        type: 'response.output_item.added',
        output_index: downstreamIndex,
        item: nextItem,
      });
      continue;
    }

    if (event.type === 'response.output_item.done') {
      const upstreamIndex = event.output_index;
      const intercepted = interceptedByUpstreamIndex.get(upstreamIndex);
      if (intercepted !== undefined) {
        interceptedByUpstreamIndex.delete(upstreamIndex);
        if (
          event.item.type !== 'function_call'
          || event.item.name !== intercepted.addedItem.name
          || event.item.call_id !== intercepted.addedItem.call_id
          || event.item.id !== intercepted.addedItem.id
        ) {
          throw new Error('Upstream changed a server-tool function identity before closing its call.');
        }
        const finalDispatcher = event.item.namespace === undefined ? dispatchers.get(event.item.name) : undefined;
        if (finalDispatcher === undefined) {
          const downstreamIndex = intercepted.reservedOutputIndex;
          const itemId = intercepted.addedItem.id ?? event.item.id;
          const doneItem = itemId === undefined ? event.item : { ...event.item, id: itemId };
          openItems.set(upstreamIndex, downstreamIndex);
          if (itemId !== undefined) openItemIds.set(upstreamIndex, itemId);
          sawClientToolCall = true;
          yield stamp({
            type: 'response.output_item.added',
            output_index: downstreamIndex,
            item: { ...doneItem, arguments: '', status: 'in_progress' },
          });
          for (const buffered of intercepted.bufferedEvents) {
            const rewritten = rewriteOutputIndex(buffered, openItems, openItemIds, merge);
            if (rewritten !== null) yield stamp(rewritten);
          }
          yield stamp({ type: 'response.output_item.done', output_index: downstreamIndex, item: doneItem });
          recordOutput(merge, downstreamIndex, doneItem);
          budget.release(intercepted.retainedBytes);
          continue;
        }
        const rawBytes = budget.retain(event.item);
        const call: InterceptedFunctionCall = {
          functionCall: event.item,
          parsedArguments: parseServerToolArguments(event.item.arguments),
        };
        const callBytes = rawBytes + budget.retain(call.parsedArguments);
        intercepted.bufferedEvents.length = 0;
        budget.release(intercepted.retainedBytes);
        const slots = finalDispatcher({ intercepted: call, loopState });
        let remainingSlots = slots.length;
        if (remainingSlots === 0) budget.release(callBytes);
        sawServerToolCall = true;
        if (loopState.remainingToolCalls !== undefined) loopState.remainingToolCalls -= 1;
        for (const [slotIndex, slot] of slots.entries()) {
          const carrierIndex = slotIndex === 0 ? intercepted.reservedOutputIndex : merge.outputIndex++;
          const outputIndex = merge.outputIndex++;
          const carrierId = createRandomOpenAIResponsesItemId('reasoning');
          const slotBytes = budget.retain({
            id: slot.id,
            startItem: slot.startItem,
            startEvents: slot.startEvents,
            outputIndex,
            carrierIndex,
            carrierId,
          });
          const release = (): void => {
            budget.release(slotBytes);
            if (--remainingSlots === 0) budget.release(callBytes);
          };
          dispatchedSlots.push({ intercepted: call, slot, outputIndex, carrierIndex, carrierId, release });
          yield stamp({
            type: 'response.output_item.added',
            output_index: carrierIndex,
            item: { type: 'reasoning', id: carrierId, summary: [] },
          });
          yield* serverToolStartFrames(merge, outputIndex, slot);
        }
        continue;
      }

      const downstreamIndex = openItems.get(upstreamIndex);
      if (downstreamIndex === undefined) continue;
      const itemId = openItemIds.get(upstreamIndex);
      const upstreamDoneItemId = 'id' in event.item ? event.item.id : undefined;
      const doneItem: OpenAIResponsesOutputItemEx = itemId !== undefined && upstreamDoneItemId !== itemId
        ? { ...event.item, id: itemId }
        : event.item;
      yield stamp({ type: 'response.output_item.done', output_index: downstreamIndex, item: doneItem });
      recordOutput(merge, downstreamIndex, doneItem);
      continue;
    }

    if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') {
      const intercepted = interceptedByUpstreamIndex.get(event.output_index);
      if (intercepted !== undefined) {
        intercepted.retainedBytes += budget.retain(event);
        intercepted.bufferedEvents.push(event);
        continue;
      }
      const rewritten = rewriteOutputIndex(event, openItems, openItemIds, merge);
      if (rewritten !== null) yield stamp(rewritten);
      continue;
    }

    const pending = 'output_index' in event && typeof event.output_index === 'number'
      ? interceptedByUpstreamIndex.get(event.output_index)
      : undefined;
    if (pending !== undefined) {
      pending.retainedBytes += budget.retain(event);
      pending.bufferedEvents.push(event);
      continue;
    }

    // https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/lib/responses/ResponseAccumulator.ts#L382-L386
    const rawType: string = event.type;
    if (rawType === 'ping' || rawType === 'keepalive') continue;

    const rewriteResult = rewriteOutputIndex(event, openItems, openItemIds, merge);
    if (rewriteResult !== null) {
      if (
        'item' in rewriteResult
        && isJsonObject(rewriteResult.item)
        && 'output_index' in rewriteResult
        && typeof rewriteResult.output_index === 'number'
        && (rewriteResult.type.endsWith('.added') || rewriteResult.type.endsWith('.done'))
      ) {
        recordOutput(merge, rewriteResult.output_index, rewriteResult.item as OpenAIResponsesOutputItemEx);
      }
      yield stamp(rewriteResult);
      continue;
    }

    yield stamp(event);
  }

  if (terminalStatus === undefined) {
    if (errorEvent !== undefined) {
      terminalStatus = { kind: 'error', event: errorEvent };
    } else if (merge.lastSeenModel === null) {
      terminalStatus = {
        kind: 'bare-error-pre-shell',
        error: { message: 'Upstream stream ended without a terminal event (no response.created observed)', code: 'server_error' },
      };
    } else {
      terminalStatus = {
        kind: 'failed',
        response: {
          id: merge.synthesizedResponseId,
          object: 'response',
          model: ensureModel(),
          output: [],
          status: 'failed',
          error: { message: 'Upstream stream ended without a terminal event.', code: 'server_error' },
          incomplete_details: null,
        },
      };
    }
  }

  if (interceptedByUpstreamIndex.size > 0) {
    const unmatched = [...interceptedByUpstreamIndex.keys()];
    const priorKind = terminalStatus.kind;
    const priorLabel = priorKind === 'error'
      ? 'an error event'
      : priorKind === 'bare-error-pre-shell'
        ? 'a pre-shell bare error'
        : `response.${priorKind}`;
    terminalStatus = {
      kind: 'failed',
      response: {
        id: merge.synthesizedResponseId,
        object: 'response',
        model: ensureModel(),
        output: [],
        status: 'failed',
        error: {
          message: `Upstream emitted ${priorLabel} without closing shim call items at upstream output_index ${unmatched.join(', ')}.`,
          code: 'server_error',
        },
        incomplete_details: null,
      },
    };
  }

  return {
    dispatchedSlots,
    sawServerToolCall,
    sawClientToolCall,
    turnUsage,
    terminalStatus,
    ...(errorEvent === undefined ? {} : { errorEvent }),
  };
};

type SynthesizedTerminal =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly error: OpenAIResponsesResultEx['error'] }
  | { readonly kind: 'incomplete'; readonly incompleteDetails: OpenAIResponsesResultEx['incomplete_details'] };

const SYNTHESIZED_TERMINAL_FRAME: Record<
  SynthesizedTerminal['kind'],
  { readonly type: 'response.completed' | 'response.failed' | 'response.incomplete'; readonly status: OpenAIResponsesResultEx['status'] }
> = {
  completed: { type: 'response.completed', status: 'completed' },
  failed: { type: 'response.failed', status: 'failed' },
  incomplete: { type: 'response.incomplete', status: 'incomplete' },
};

const synthesizeTerminalEnvelope = (
  state: MergeState,
  kind: SynthesizedTerminal,
  active: readonly ActiveServerTool[],
): ProtocolFrame<OpenAIResponsesStreamEventEx> => {
  if (state.lastSeenModel === null) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses terminal envelope before upstream `response.created` reports a model.');
  }
  if (state.upstreamResponseSnapshot === undefined) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses terminal envelope before upstream `response.created` is captured.');
  }
  const output = materializeAccumulatedOutput(state);
  const usage = usageForWire(state);
  const frame = SYNTHESIZED_TERMINAL_FRAME[kind.kind];
  const snapshot = state.upstreamResponseSnapshot;
  const restoredTools = restoreEchoedTools(snapshot.tools, active);
  const restoredToolChoice = restoreEchoedToolChoice(snapshot.tool_choice, active);
  return eventFrame({
    type: frame.type,
    sequence_number: state.sequenceNumber++,
    response: {
      ...snapshot,
      id: state.synthesizedResponseId,
      object: 'response',
      model: state.lastSeenModel,
      status: frame.status,
      output,
      ...(restoredTools !== undefined ? { tools: restoredTools } : {}),
      ...(restoredToolChoice !== undefined ? { tool_choice: restoredToolChoice } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(kind.kind === 'failed' ? { error: kind.error } : {}),
      ...(kind.kind === 'incomplete' ? { incomplete_details: kind.incompleteDetails } : {}),
    },
  } as OpenAIResponsesStreamEventEx);
};

type ResponsesStream = ManagedStream<OpenAIResponsesStreamEventEx, ProtocolStreamError>;
type ResponsesStreamItem = Result<OpenAIResponsesStreamEventEx, ProtocolStreamError>;

const onlyEvents = function* (
  frames: Iterable<ProtocolFrame<OpenAIResponsesStreamEventEx>>,
): Generator<ResponsesStreamItem> {
  for (const frame of frames) {
    if (frame.type === 'event') yield { ok: true, value: frame.event };
  }
};

async function* materializeServerToolItems(
  dispatchedSlots: DispatchedServerToolSlot[],
  merge: MergeState,
  codec: SidecarCodec,
): AsyncGenerator<ResponsesStreamItem, HostedToolFailure | undefined> {
  dispatchedSlots.reverse();
  try {
    while (dispatchedSlots.length > 0) {
      const { intercepted, slot, outputIndex, carrierIndex, carrierId, release } = dispatchedSlots.pop()!;
      try {
        const lifecycle = slot.run();
        let step = await lifecycle.next();
        while (!step.done) {
          yield* onlyEvents([stampServerToolEvent(merge, outputIndex, slot.id, step.value)]);
          step = await lifecycle.next();
        }
        if ('failure' in step.value) return step.value.failure;
        const replayItem: OpenAIResponsesOutputItemEx = {
          type: 'reasoning',
          id: carrierId,
          summary: [],
          encrypted_content: await codec.encode({
            v: SERVER_TOOL_REPLAY_VERSION,
            type: step.value.item.type,
            functionCall: intercepted.functionCall,
            ...(step.value.replayData === undefined ? {} : { data: step.value.replayData }),
          }),
        };
        recordOutput(merge, carrierIndex, replayItem);
        yield {
          ok: true,
          value: {
            type: 'response.output_item.done',
            output_index: carrierIndex,
            item: replayItem,
            sequence_number: merge.sequenceNumber++,
          },
        };
        yield* onlyEvents(serverToolEndFrames(merge, outputIndex, slot, step.value));
      } finally {
        release();
      }
    }
  } finally {
    for (const slot of dispatchedSlots) slot.release();
    dispatchedSlots.length = 0;
  }
}

const consumeHostedTurn = async function* (
  source: ResponsesStream,
  context: HostedToolContext,
  merge: MergeState,
  firstTurn: boolean,
  hosted: ReadonlyMap<string, ServerToolHostedDispatch['dispatcher']>,
  loop: ServerToolLoopState,
  active: readonly ActiveServerTool[],
): AsyncGenerator<ResponsesStreamItem, { readonly turn: TurnSummary; readonly failure?: ProtocolStreamError }> {
  let failure: ProtocolStreamError | undefined;
  const cursor = context.scope.read(source);
  let sourceState: 'open' | 'done' | 'err' = 'open';

  const frames = async function* (): AsyncGenerator<ProtocolFrame<OpenAIResponsesStreamEventEx>> {
    for await (const item of cursor) {
      if (item.ok) {
        yield eventFrame(item.value);
        continue;
      }
      sourceState = 'err';
      failure = item.error;
      const { failed } = openAIResponsesFailureEvents(item.error);
      if (failed !== undefined) yield eventFrame(failed);
      return;
    }
    sourceState = 'done';
  };

  try {
    const dispatchers = new Map<string, ServerToolDispatcher>();
    for (const [name, dispatch] of hosted) dispatchers.set(name, args => dispatch(args, context));
    const events = consumeTurnStreaming(frames(), merge, firstTurn, dispatchers, loop, active);
    for (;;) {
      const next = await events.next();
      if (next.done) return { turn: next.value, ...(failure === undefined ? {} : { failure }) };
      if (next.value.type === 'event' && next.value.event.type !== 'error') {
        yield { ok: true, value: next.value.event };
      }
    }
  } finally {
    if (sourceState === 'open') cursor.discard();
  }
};

const failedResource = (
  state: MergeState,
  active: readonly ActiveServerTool[],
  error: OpenAIResponsesResultEx['error'],
): Extract<OpenAIResponsesStreamEventEx, { type: 'response.failed' }> | undefined => {
  if (state.lastSeenModel === null || state.upstreamResponseSnapshot === undefined) return undefined;
  const frame = synthesizeTerminalEnvelope(state, { kind: 'failed', error }, active);
  if (frame.type !== 'event' || frame.event.type !== 'response.failed') {
    throw new TypeError('Expected a failed Responses resource');
  }
  return frame.event;
};

const responseErrorFromEvent = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): OpenAIResponsesErrorEx | null => {
  const payload = openAIResponsesStreamErrorPayload(event);
  if (typeof payload.code !== 'string' || typeof payload.message !== 'string') return null;
  return { ...payload, code: payload.code, message: payload.message };
};

const hostedScalarFailure = (
  outcome: ProtocolError,
  state: MergeState,
  active: readonly ActiveServerTool[],
): ProtocolStreamError => {
  const body = isJsonObject(outcome.error) ? outcome.error : {};
  const error = isJsonObject(body.error) ? body.error : body;
  const message = typeof error.message === 'string'
    ? error.message
    : typeof outcome.error === 'string'
      ? outcome.error
      : 'OpenAI Responses hosted tool continuation failed';
  const code = typeof error.code === 'string' ? error.code : 'server_error';
  const details = { ...error, message, code };
  const notification: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> = isJsonObject(body.error)
    ? {
        ...body,
        type: 'error',
        error: details,
        sequence_number: state.sequenceNumber++,
      }
    : {
        ...details,
        type: 'error',
        sequence_number: state.sequenceNumber++,
      };
  const failed = failedResource(state, active, responseErrorFromEvent(notification));
  return openAIResponsesProtocolError(new Error(message, { cause: outcome.error }), {
    notification,
    ...(failed === undefined ? {} : { failed }),
  });
};

const prepareHostedToolsWith = async (
  facts: HostedToolRequest,
  scope: HostedToolPreparation,
  registrations: readonly ServerToolRegistration[],
) => {
  const active: ActiveServerTool[] = [];
  const preparedTools: Array<Extract<ServerToolPrepareResult, { type: 'active' }>> = [];
  let payload = facts.payload;

  for (const prepare of registrations) {
    const prepared = await prepare(facts, scope);
    if (prepared.type === 'inactive') continue;
    if (prepared.type === 'abort') {
      const outcome: ProtocolError = {
        kind: 'error',
        source: 'local',
        error: openaiInternalErrorPayload(toInternalDebugError(prepared.cause)),
      };
      return { kind: 'error' as const, http: null, outcome };
    }
    if (prepared.type === 'invalid-request') {
      const error = {
        error: {
          message: prepared.message,
          type: prepared.errorType ?? 'invalid_request_error',
          param: prepared.param,
          code: prepared.code === undefined ? 'invalid_request_error' : prepared.code,
        },
      };
      const http: HttpResponseFact = {
        status: 400,
        statusText: '',
        headers: [['content-type', 'application/json']],
        body: null,
      };
      const outcome: ProtocolError = { kind: 'error', source: 'local', error };
      return { kind: 'error' as const, http, outcome };
    }
    preparedTools.push(prepared);
  }
  if (preparedTools.length === 0) return { kind: 'unchanged' as const };

  for (const prepared of preparedTools) {
    const currentTools = Array.isArray(payload.tools) ? payload.tools : [];
    const toolName = resolveServerToolName(prepared.baseToolName, currentTools, payload.input, payload.tool_choice);
    const { hosted } = prepared;
    const choice = payload.tool_choice;
    let helperFunctionChoice: {
      readonly original: Exclude<OpenAIResponsesToolChoice, string>;
      readonly rewritten: Exclude<OpenAIResponsesToolChoice, string>;
    } | undefined;
    if (hosted !== undefined && toolName !== prepared.baseToolName && typeof choice === 'object' && choice !== null) {
      const clientOwnsName = currentTools.some(
        tool =>
          (tool.type === 'function' || tool.type === 'custom')
          && tool.name === prepared.baseToolName
          && (!('namespace' in tool) || tool.namespace === undefined),
      ) || historicalClientCallableUsesName(prepared.baseToolName, payload.input);
      if (!clientOwnsName) {
        const rebaseSelector = <T>(selector: T): T => {
          if (
            typeof selector !== 'object'
            || selector === null
            || !('type' in selector)
            || selector.type !== 'function'
            || !('name' in selector)
            || selector.name !== prepared.baseToolName
            || ('namespace' in selector && selector.namespace !== undefined)
          ) {
            return selector;
          }
          return { ...selector, name: toolName };
        };
        let rewritten = choice;
        if (choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
          const tools = choice.tools.map(rebaseSelector);
          if (tools.some((tool, index) => tool !== choice.tools[index])) rewritten = { ...choice, tools };
        } else {
          rewritten = rebaseSelector(choice);
        }
        if (rewritten !== choice) helperFunctionChoice = { original: choice, rewritten };
      }
    }

    let canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
    if (hosted !== undefined) {
      const rewrite = rewriteHostedDeclarations(payload, hosted, toolName);
      canonicalHostedTool = rewrite.canonicalTopLevelHostedTool;
      payload = rewrite.payload;
    }
    const originalToolChoice = helperFunctionChoice?.original ?? hostedToolChoiceToRestore(choice, hosted, toolName);
    if (helperFunctionChoice !== undefined) {
      payload = { ...payload, tool_choice: helperFunctionChoice.rewritten };
    }
    active.push({ ...prepared, toolName, canonicalHostedTool, originalToolChoice });
  }

  if (payload.tool_choice !== undefined) {
    const rewrittenToolChoice = rewriteHostedToolChoice(payload.tool_choice, active);
    if (rewrittenToolChoice !== payload.tool_choice) payload = { ...payload, tool_choice: rewrittenToolChoice };
  }

  const canonicalInput = payload.input;
  const replayCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.OpenAIResponsesHostedToolCall);
  const nextInput = await expandServerToolHistory(canonicalInput, active, replayCodec);
  const request = nextInput === canonicalInput ? payload : { ...payload, input: nextInput };
  return { kind: 'prepared' as const, request, canonicalInput, replayCodec, active };
};

export const prepareOpenAIResponsesHostedHistory = (
  facts: HostedToolRequest,
  scope: HostedToolPreparation,
) => prepareHostedToolsWith(facts, scope, [createWebSearchServerTool(), createImageGenerationServerTool()]);

const { defineStage } = chatFactsFor<'openaiResponses'>();

export const createOpenAIResponsesHostedToolsStage = (
  subRequests: OpenAIResponsesSubRequestEntries,
) => {
  const registrations: readonly ServerToolRegistration[] = [
    createWebSearchServerTool({
      alphaSearch: subRequests.alphaSearch,
      localWebSearch: subRequests.localWebSearch,
    }),
    createImageGenerationServerTool({
      imageGenerations: subRequests.imageGenerations,
      imageEdits: subRequests.imageEdits,
    }),
  ];

  return defineStage({
    name: 'openaiResponses.hosted-tools',
    through: {
      request: {
        needs: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
          model: required<UpstreamModelSnapshot>(),
          target: required<ChatTargetApi>(),
        },
        provides: { payload: required<CanonicalOpenAIResponsesPayload>() },
        consumes: [],
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          usage: optional<Deferred<UsageObservation>>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          usage: optional<Deferred<UsageObservation>>(),
        },
        consumes: [],
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
    async execute(facts, scope) {
      const prepared = await prepareHostedToolsWith(facts, scope, registrations);
      if (prepared.kind === 'error') return { http: prepared.http, outcome: prepared.outcome };
      if (prepared.kind === 'unchanged') return await scope.next(facts);
      const { request, canonicalInput, replayCodec, active } = prepared;

      const hosted = new Map<string, ServerToolHostedDispatch['dispatcher']>();
      for (const entry of active) {
        if (entry.hosted !== undefined) hosted.set(entry.toolName, entry.hosted.dispatcher);
      }

      const first = await scope.next({ ...facts, payload: request });
      if (hosted.size === 0 || first.outcome.kind !== 'stream') return first;

      const loop: ServerToolLoopState = {
        iterationCount: 1,
        remainingToolCalls: typeof request.max_tool_calls === 'number' ? request.max_tool_calls : undefined,
      };
      const demoteChoice = isForcedServerToolChoice(request.tool_choice, hosted);
      const roundsUsage = Promise.withResolvers<readonly PromiseSettledResult<UsageObservation>[]>();

      const stream = scope.wrapStream(first.outcome.stream, async function* (inner, producer): AsyncGenerator<ResponsesStreamItem> {
        const merge = createMergeState();
        let source = inner;
        let roundPayload = request;
        const extraUsagePromises: Promise<UsageObservation>[] = [];
        let activeRoundCall: Promise<unknown> | undefined;

        const discardActiveRound = (abort: boolean): void => {
          if (activeRoundCall === undefined) return;
          const call = activeRoundCall;
          activeRoundCall = undefined;
          if (abort) producer.abort(call).discard();
          else producer.discard(call);
        };

        try {
          for (;;) {
            const { turn, failure } = yield* consumeHostedTurn(
              source,
              {
                facts: { payload: roundPayload, model: facts.model, target: facts.target },
                scope: producer,
              },
              merge,
              loop.iterationCount === 1,
              hosted,
              loop,
              active,
            );
            merge.accumulatedUsage = sumUsage(merge.accumulatedUsage, turn.turnUsage);

            if (failure !== undefined) {
              if (producer.signal.aborted) {
                yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                discardActiveRound(true);
                return;
              }
              const native = openAIResponsesFailureEvents(failure);
              if (failure.kind !== 'protocol' || (native.notification === undefined && native.failed === undefined)) {
                yield { ok: false, error: failure };
                discardActiveRound(true);
                return;
              }
              const error = native.failed?.response.error
                ?? (native.notification ? responseErrorFromEvent(native.notification) : null);
              const notification = native.notification === undefined
                ? undefined
                : { ...native.notification, sequence_number: merge.sequenceNumber++ };
              const failed = native.failed === undefined
                ? undefined
                : failedResource(merge, active, error) ?? native.failed;
              yield {
                ok: false,
                error: openAIResponsesProtocolError(failure.cause, {
                  ...(notification === undefined ? {} : { notification }),
                  ...(failed === undefined ? {} : { failed }),
                }),
              };
              discardActiveRound(true);
              return;
            }

            discardActiveRound(false);

            const ending = turn.terminalStatus;
            if (ending.kind === 'failed' || ending.kind === 'bare-error-pre-shell' || ending.kind === 'error') {
              if (producer.signal.aborted) {
                yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                return;
              }
              const error = ending.kind === 'failed'
                ? ending.response.error
                : ending.kind === 'error'
                  ? responseErrorFromEvent(ending.event)
                  : ending.error;
              const rawNotification = ending.kind === 'error' ? ending.event : turn.errorEvent;
              const notification = rawNotification === undefined
                ? undefined
                : { ...rawNotification, sequence_number: merge.sequenceNumber++ };
              const failed = failedResource(merge, active, error);
              yield {
                ok: false,
                error: openAIResponsesProtocolError(
                  new Error(error?.message ?? 'OpenAI Responses hosted tool stream failed'),
                  {
                    ...(notification === undefined ? {} : { notification }),
                    ...(failed === undefined ? {} : { failed }),
                  },
                ),
              };
              return;
            }

            if (turn.sawServerToolCall) {
              if (producer.signal.aborted) {
                yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                return;
              }
              const toolFailure = yield* materializeServerToolItems(turn.dispatchedSlots, merge, replayCodec);
              if (toolFailure !== undefined) {
                if (producer.signal.aborted) {
                  yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
                  return;
                }
                yield {
                  ok: false,
                  error: toolFailure.kind === 'abort' ? toolFailure : hostedScalarFailure(toolFailure, merge, active),
                };
                return;
              }
            }

            if (ending.kind === 'incomplete') {
              const frame = synthesizeTerminalEnvelope(
                merge,
                { kind: 'incomplete', incompleteDetails: ending.response.incomplete_details },
                active,
              );
              if (frame.type === 'event') yield { ok: true, value: frame.event };
              return;
            }

            if (!turn.sawServerToolCall || turn.sawClientToolCall) {
              const frame = synthesizeTerminalEnvelope(merge, { kind: 'completed' }, active);
              if (frame.type === 'event') yield { ok: true, value: frame.event };
              return;
            }

            const input = await expandServerToolHistory(
              [
                ...canonicalInput,
                ...toOpenAIResponsesInputItems(materializeAccumulatedOutput(merge)),
              ],
              active,
              replayCodec,
            );
            const { max_tool_calls: _maxToolCalls, ...base } = roundPayload;
            const choice = base.tool_choice;
            roundPayload = {
              ...base,
              input,
              ...(loop.remainingToolCalls === undefined ? {} : { max_tool_calls: Math.max(0, loop.remainingToolCalls) }),
              ...(demoteChoice
                ? {
                    tool_choice: typeof choice === 'object' && choice?.type === 'allowed_tools'
                      ? { ...choice, mode: 'auto' }
                      : 'auto',
                  }
                : {}),
            };
            if (producer.signal.aborted) {
              yield { ok: false, error: { kind: 'abort', cause: producer.signal.reason } };
              return;
            }

            loop.iterationCount++;
            const roundCall = producer.next({ ...facts, payload: roundPayload });
            activeRoundCall = roundCall;
            const next = await roundCall;
            if (next.usage !== undefined) {
              const roundUsage = producer.read(next.usage);
              void roundUsage.catch(() => undefined);
              extraUsagePromises.push(roundUsage);
            }
            if (next.outcome.kind === 'error') {
              const error: ProtocolStreamError = producer.signal.aborted
                ? { kind: 'abort', cause: producer.signal.reason }
                : hostedScalarFailure(next.outcome, merge, active);
              yield { ok: false, error };
              discardActiveRound(true);
              return;
            }
            source = next.outcome.stream;
          }
        } finally {
          discardActiveRound(true);
          roundsUsage.resolve(Promise.allSettled(extraUsagePromises));
        }
      });

      if (first.usage !== undefined) {
        const usage = scope.wrapDeferred(first.usage, async (innerUsage, producer) => {
          const [firstSettled, extraSettled] = await Promise.all([
            producer.read(innerUsage).then(
              value => ({ status: 'fulfilled' as const, value }),
              reason => ({ status: 'rejected' as const, reason }),
            ),
            roundsUsage.promise,
          ]);
          if (firstSettled.status === 'rejected') throw firstSettled.reason;
          const observations: UsageObservation[] = [firstSettled.value];
          for (const entry of extraSettled) {
            if (entry.status === 'rejected') throw entry.reason;
            observations.push(entry.value);
          }
          return observations.length === 1
            ? observations[0]!
            : mergeUsageObservations(observations);
        });
        return { ...first, outcome: { kind: 'stream', stream }, usage };
      }

      const usage = scope.createDeferred(async () => {
        const extraSettled = await roundsUsage.promise;
        const observations: UsageObservation[] = [];
        for (const entry of extraSettled) {
          if (entry.status === 'rejected') throw entry.reason;
          observations.push(entry.value);
        }
        return mergeUsageObservations(observations);
      });
      return { ...first, outcome: { kind: 'stream', stream }, usage };
    },
  });
};
