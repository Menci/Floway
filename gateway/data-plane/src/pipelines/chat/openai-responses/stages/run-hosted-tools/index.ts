import { jsonrepair } from 'jsonrepair';

import { internalDebugErrorFields, toInternalDebugError } from '../../../../../shared/internal-error.ts';
import {
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  type GatewayServices,
} from '../../../../common/index.ts';
import { sidecarCodecFactoryFor, SidecarDomain, type ChatTargetApi } from '../../../common/index.ts';
import {
  openaiResponsesInputError,
  openaiResponsesStreamErrorMessage,
} from '../../lib/errors.ts';
import { openaiResponsesTargetPicker } from '../../lib/shape.ts';
import { sumOpenAIResponsesUsage, type OpenAIResponsesUsage } from '../../lib/usage.ts';
import { imageGenerationHostedTool } from './image-generation.ts';
import { webSearchHostedTool } from './web-search.ts';
import {
  isJsonObject,
  parseJSONWithRawNumbers,
  readSafeJsonInteger,
  requireNonNegativeSafeJsonInteger,
  unspillAllLazyText,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  createStream,
  defineStep,
  err,
  ok,
  required,
  service,
  type CompiledPipeline,
  type Err,
  type Result,
  type Scope,
  type StageScope,
  type StreamReader,
} from '@floway-dev/pipeline';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesAssistantInputItem,
  isOpenAIResponsesTerminalEvent,
  WEB_SEARCH_HOSTED_TYPE_NAMES,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesErrorPayload,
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
  formatBufferedBodySnippet,
  operationOk,
  type OpenAIResponsesAction,
  type OperationError,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

interface HostedToolSubRequestHandle<O> {
  readonly response: O;
  readonly release: () => void;
}

export interface HostedToolProducerContext {
  readonly producer: StageScope<GatewayServices>;
  readonly openSubRequest: <I, O>(
    entry: CompiledPipeline<I, O, GatewayServices>,
    req: I,
  ) => Promise<HostedToolSubRequestHandle<O>>;
  readonly runSubRequest: <I, O>(
    entry: CompiledPipeline<I, O, GatewayServices>,
    req: I,
  ) => Promise<O>;
}

interface MergeState {
  sequenceNumber: number;
  outputIndex: number;
  accumulatedOutput: Map<number, OpenAIResponsesOutputItemEx>;
  accumulatedUsage: OpenAIResponsesUsage | undefined;
  lastSeenModel: string | null;
  synthesizedResponseId: string;
  upstreamResponseSnapshot: OpenAIResponsesResultEx | undefined;
  firstTurnEchoedTools: OpenAIResponsesResultEx['tools'];
  firstTurnEchoedToolChoice: OpenAIResponsesToolChoice | null | undefined;
  firstTurnEchoedMaxToolCalls: OpenAIResponsesResultEx['max_tool_calls'];
}

interface InterceptedFunctionCall {
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly parsedArguments: Record<string, unknown> | null;
}

export type HostedToolOutputItem = { type: string; id?: string; [key: string]: unknown };
export type HostedToolLifecycleEvent = { type: string; [key: string]: unknown };

export interface HostedToolSlotResult {
  readonly item: HostedToolOutputItem;
  readonly endEvents: HostedToolLifecycleEvent[];
  readonly replayData?: unknown;
}

export type HostedToolSlotReturn =
  | HostedToolSlotResult
  | { readonly aborted: true; readonly reason?: unknown };

interface OpenAIResponsesHostedToolCallPayload {
  readonly v: 1;
  readonly type: string;
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly data?: unknown;
}

const SERVER_TOOL_REPLAY_VERSION = 1;

export type HostedToolHistoryExpansion = (
  | { readonly callSource: 'replay' }
  | { readonly callSource: 'synthesized'; readonly synthesizedCall: { readonly callId: string; readonly arguments: string } }
) & {
  readonly output: OpenAIResponsesFunctionCallOutputItem<TextValue>['output'];
  readonly feedback?: Array<Extract<CanonicalOpenAIResponsesInputItem<TextValue>, { type: 'message' }> & { role: 'user' }>;
};

interface HostedToolResultSlot {
  readonly id: string;
  readonly startItem: HostedToolOutputItem;
  readonly startEvents: readonly HostedToolLifecycleEvent[];
  readonly run: () => AsyncGenerator<HostedToolLifecycleEvent, HostedToolSlotReturn>;
}

export interface HostedToolLoopState {
  iterationCount: number;
  remainingToolCalls: number | undefined;
}

interface DispatchedHostedToolSlot {
  readonly intercepted: InterceptedFunctionCall;
  readonly slot: HostedToolResultSlot;
  readonly outputIndex: number;
  readonly carrierIndex: number;
  readonly carrierId: string;
}

interface HostedToolDispatchArgs {
  readonly intercepted: InterceptedFunctionCall;
  readonly loopState: HostedToolLoopState;
  readonly currentInput: readonly CanonicalOpenAIResponsesInputItem<TextValue>[];
  readonly producerCtx: HostedToolProducerContext;
}

export type HostedToolDispatcher = (args: HostedToolDispatchArgs) => HostedToolResultSlot[];

interface HostedToolDispatchSpec {
  readonly hostedTypes: readonly string[];
  recognizeHostedTool(raw: OpenAIResponsesTool<TextValue>): OpenAIResponsesHostedTool<TextValue> | undefined;
  buildFunctionTool(canonical: OpenAIResponsesHostedTool<TextValue>, toolName: string): OpenAIResponsesFunctionTool;
  readonly dispatcher: HostedToolDispatcher;
}

type HostedToolPrepareResult =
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
    readonly payload?: CanonicalOpenAIResponsesPayload<TextValue>;
    readonly expandHistoryItem?: (
      item: CanonicalOpenAIResponsesInputItem<TextValue>,
      replay?: { readonly data: unknown },
    ) => HostedToolHistoryExpansion | undefined;
    readonly hosted?: HostedToolDispatchSpec;
  };

interface HostedToolPrepareContext {
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly model: UpstreamModel;
  readonly scope: Pick<Scope, 'signal'> & { readonly services: GatewayServices };
  readonly targetApi: ChatTargetApi;
}

export type HostedToolRegistration = (
  context: HostedToolPrepareContext,
) => HostedToolPrepareResult | Promise<HostedToolPrepareResult>;

type ActiveHostedTool = Extract<HostedToolPrepareResult, { readonly type: 'active' }> & {
  readonly toolName: string;
  readonly canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
  readonly originalToolChoice: Exclude<OpenAIResponsesToolChoice, string> | undefined;
};

type UpstreamTerminal =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly response: OpenAIResponsesResultEx }
  | { readonly kind: 'incomplete'; readonly response: OpenAIResponsesResultEx }
  | { readonly kind: 'error'; readonly event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> }
  | { readonly kind: 'stream-error'; readonly error: OperationStreamError }
  | { readonly kind: 'bare-error-pre-shell'; readonly error: OpenAIResponsesErrorEx };

interface TurnSummary {
  readonly dispatchedSlots: DispatchedHostedToolSlot[];
  readonly sawServerToolCall: boolean;
  readonly sawClientToolCall: boolean;
  readonly sawRejectedHostedCall: boolean;
  readonly sawAnswerOutput: boolean;
  readonly turnUsage: OpenAIResponsesUsage | undefined;
  readonly terminalStatus: UpstreamTerminal;
}

const createMergeState = (): MergeState => ({
  sequenceNumber: 0,
  outputIndex: 0,
  accumulatedOutput: new Map(),
  accumulatedUsage: undefined,
  lastSeenModel: null,
  synthesizedResponseId: `resp_shim_${crypto.randomUUID().replace(/-/g, '')}`,
  upstreamResponseSnapshot: undefined,
  firstTurnEchoedTools: undefined,
  firstTurnEchoedToolChoice: undefined,
  firstTurnEchoedMaxToolCalls: undefined,
});

const materializeAccumulatedOutput = (state: MergeState): OpenAIResponsesOutputItemEx[] => {
  const sorted = [...state.accumulatedOutput.keys()].sort((a, b) => a - b);
  return sorted.map(k => state.accumulatedOutput.get(k)!);
};

const rewriteHostedToolChoice = (
  toolChoice: OpenAIResponsesToolChoice | null,
  active: readonly ActiveHostedTool[],
): OpenAIResponsesToolChoice | null => {
  if (toolChoice == null || typeof toolChoice === 'string') return toolChoice;
  if (toolChoice.type === 'allowed_tools' && Array.isArray(toolChoice.tools)) {
    const tools = toolChoice.tools.map(selector => {
      if (typeof selector !== 'object' || selector === null || typeof selector.type !== 'string' || selector.namespace !== undefined) {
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
  hosted: HostedToolDispatchSpec | undefined,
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

// Native declarations and their output items share the hosted call budget.
// Client-side tool search and local shell commands run outside the provider.
// https://developers.openai.com/api/reference/python/resources/responses/methods/create
const isNativeHostedToolOrCall = (item: { type?: unknown; execution?: unknown; environment?: unknown }): boolean => {
  switch (item.type) {
  case 'file_search':
  case 'file_search_call':
  case 'web_search_call':
  case 'image_generation':
  case 'image_generation_call':
  case 'code_interpreter':
  case 'code_interpreter_call':
  case 'mcp':
  case 'mcp_call':
    return true;
  case 'tool_search':
  case 'tool_search_call':
    return item.execution !== 'client';
  case 'shell':
  case 'shell_call':
    return isJsonObject(item.environment) && item.environment.type !== 'local';
  default:
    return WEB_SEARCH_HOSTED_TYPE_NAMES.some(type => type === item.type);
  }
};

const reserveHostedCall = (state: HostedToolLoopState): boolean => {
  if (state.remainingToolCalls === undefined) return true;
  if (state.remainingToolCalls <= 0) return false;
  state.remainingToolCalls -= 1;
  return true;
};

// Check the rewritten name since client declarations can displace a helper.
// https://developers.openai.com/api/docs/guides/function-calling
const allowsHostedCall = (choice: OpenAIResponsesToolChoice | null | undefined, name: string): boolean => {
  if (choice == null || typeof choice === 'string') return choice !== 'none';
  if (choice.type === 'function') return choice.name === name;
  return choice.type === 'allowed_tools' && Array.isArray(choice.tools) && choice.tools.some(selector =>
    selector?.type === 'function' && selector.name === name);
};

// max_tool_calls counts built-in calls. Preserve the caller's client functions
// and allowed subset when the last slot is spent, including input declarations.
// https://developers.openai.com/api/reference/python/resources/responses/methods/create
const afterHostedBudget = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  dispatchers: ReadonlyMap<string, HostedToolDispatcher>,
): CanonicalOpenAIResponsesPayload<TextValue> => {
  const keep = (tool: { type?: unknown; name?: unknown; namespace?: unknown }): boolean =>
    tool.type === 'function'
      ? tool.namespace !== undefined || typeof tool.name !== 'string' || !dispatchers.has(tool.name)
      : !isNativeHostedToolOrCall(tool);
  const { max_tool_calls: _max, tool_choice: choice, ...rest } = payload;
  const tools = payload.tools?.filter(keep);
  const input = payload.input.map(item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const remaining = item.tools.filter(keep);
    return remaining.length === item.tools.length ? item : { ...item, tools: remaining };
  });
  const remaining = { ...rest, input, ...(tools === undefined ? {} : { tools }) };
  if (typeof choice === 'object' && choice?.type === 'allowed_tools') {
    const allowed = choice.tools.filter(keep);
    return { ...remaining, tool_choice: allowed.length === 0 ? 'none' : { ...choice, mode: 'auto', tools: allowed } };
  }
  const hasClientTools = (tools?.length ?? 0) > 0 || input.some(item =>
    (item.type === 'additional_tools' || item.type === 'tool_search_output') && item.tools.length > 0);
  return { ...remaining, tool_choice: hasClientTools ? 'auto' : 'none' };
};

const isForcedServerToolChoice = (
  choice: OpenAIResponsesToolChoice | null | undefined,
  dispatchers: ReadonlyMap<string, HostedToolDispatcher>,
): boolean => {
  if (choice === 'required') return true;
  if (typeof choice !== 'object' || choice === null) return false;
  if (choice.type === 'function') return dispatchers.has(choice.name);
  if (choice.type !== 'allowed_tools' || choice.mode !== 'required' || !Array.isArray(choice.tools)) return false;
  return choice.tools.some(selector =>
    selector?.type === 'function'
    && selector.namespace === undefined
    && typeof selector.name === 'string'
    && dispatchers.has(selector.name));
};

const restoreEchoedToolChoice = (
  toolChoice: OpenAIResponsesToolChoice | null | undefined,
  active: readonly ActiveHostedTool[],
): OpenAIResponsesToolChoice | null | undefined => {
  for (const entry of active) {
    if (entry.originalToolChoice !== undefined) return entry.originalToolChoice;
  }
  return toolChoice;
};

const restoreEchoedTools = (
  tools: readonly OpenAIResponsesTool[] | undefined,
  active: readonly ActiveHostedTool[],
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

const resolveServerToolName = (
  baseName: string,
  tools: readonly OpenAIResponsesTool<TextValue>[],
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[] = [],
  choice?: OpenAIResponsesToolChoice | null,
): string => {
  const MAX_NAME_RESOLUTION_ATTEMPTS = 1000;
  const taken = new Set<string>();
  const reserveTools = (inventory: readonly OpenAIResponsesTool<TextValue>[]): void => {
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
    const selectors = choice.type === 'allowed_tools'
      ? (Array.isArray(choice.tools) ? choice.tools : [])
      : [choice];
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
  for (let i = 2; i <= MAX_NAME_RESOLUTION_ATTEMPTS; i += 1) {
    const candidate = `${baseName}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`Unable to resolve a free server tool function name for ${baseName} within ${MAX_NAME_RESOLUTION_ATTEMPTS} attempts`);
};

const historicalClientCallableUsesName = (
  name: string,
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): boolean => input.some(item => {
  if (item.type === 'additional_tools' || item.type === 'tool_search_output') {
    return Array.isArray(item.tools) && item.tools.some(tool =>
      tool != null
      && (tool.type === 'function' || tool.type === 'custom')
      && tool.name === name
      && (!('namespace' in tool) || tool.namespace === undefined));
  }
  return (item.type === 'function_call' || item.type === 'custom_tool_call')
    && item.namespace === undefined
    && item.name === name;
});

const rewriteToolsForHostedShim = (
  tools: readonly OpenAIResponsesTool<TextValue>[],
  hosted: HostedToolDispatchSpec,
  toolName: string,
): { readonly rewritten: OpenAIResponsesTool<TextValue>[]; readonly canonicalHostedTool: OpenAIResponsesHostedTool<TextValue> } => {
  const rewritten: OpenAIResponsesTool<TextValue>[] = [];
  let canonicalHostedTool: OpenAIResponsesHostedTool<TextValue> | undefined;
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
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  hosted: HostedToolDispatchSpec,
  toolName: string,
): {
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly canonicalTopLevelHostedTool: OpenAIResponsesHostedTool<TextValue> | undefined;
} => {
  let matchedAny = false;
  let canonicalTopLevelHostedTool: OpenAIResponsesHostedTool<TextValue> | undefined;
  const rewrite = (
    tools: OpenAIResponsesTool<TextValue>[],
    onCanonical?: (canonical: OpenAIResponsesHostedTool<TextValue>) => void,
  ): OpenAIResponsesTool<TextValue>[] => {
    if (!tools.some(tool => hosted.recognizeHostedTool(tool) !== undefined)) return tools;
    const result = rewriteToolsForHostedShim(tools, hosted, toolName);
    matchedAny = true;
    onCanonical?.(result.canonicalHostedTool);
    return result.rewritten;
  };
  const tools = Array.isArray(payload.tools)
    ? rewrite(payload.tools, canonical => { canonicalTopLevelHostedTool = canonical; })
    : undefined;
  const input = payload.input.map(item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const rewritten = rewrite(item.tools);
    return rewritten === item.tools ? item : { ...item, tools: rewritten };
  });
  if (!matchedAny) {
    throw new Error('Hosted server-tool registration did not match any request tool');
  }
  return {
    payload: { ...payload, ...(tools === undefined ? {} : { tools }), input },
    canonicalTopLevelHostedTool,
  };
};

const parseServerToolArguments = (argumentsJson: string): Record<string, unknown> | null => {
  if (argumentsJson === '') return {};
  let parsed: unknown;
  try {
    parsed = parseJSONWithRawNumbers(jsonrepair(argumentsJson));
  } catch {
    return null;
  }
  if (!isJsonObject(parsed)) return null;
  return parsed;
};

const syntheticPrologueResponse = (
  state: MergeState,
  id: string,
  model: string,
  active: readonly ActiveHostedTool[],
  status: 'queued' | 'in_progress',
): OpenAIResponsesResultEx => {
  if (state.upstreamResponseSnapshot === undefined) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses prologue envelope before an upstream response snapshot is captured.');
  }
  const snapshot = state.upstreamResponseSnapshot;
  const restoredTools = restoreEchoedTools(state.firstTurnEchoedTools ?? snapshot.tools, active);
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
  const indexed = event as OpenAIResponsesStreamEventEx & { output_index?: unknown; item_id?: unknown };
  const upstreamIndex = readSafeJsonInteger(indexed.output_index);
  if (upstreamIndex === undefined) return null;
  let downstreamIndex = openItems.get(upstreamIndex);
  if (downstreamIndex === undefined) {
    downstreamIndex = merge.outputIndex++;
    openItems.set(upstreamIndex, downstreamIndex);
  }
  const downstreamItemId = openItemIds.get(upstreamIndex);
  return {
    ...event,
    output_index: downstreamIndex,
    ...(typeof indexed.item_id === 'string' && downstreamItemId !== undefined ? { item_id: downstreamItemId } : {}),
  } as OpenAIResponsesStreamEventEx;
};

const captureUpstreamSnapshot = (
  merge: MergeState,
  response: OpenAIResponsesResultEx,
  isFirstTurn: boolean,
): void => {
  merge.upstreamResponseSnapshot = response;
  if (isFirstTurn) {
    merge.firstTurnEchoedTools ??= response.tools;
    merge.firstTurnEchoedToolChoice = response.tool_choice;
    merge.firstTurnEchoedMaxToolCalls = response.max_tool_calls;
  }
};

const captureTerminalEvent = (
  event: OpenAIResponsesStreamEventEx,
  merge: MergeState,
  isFirstTurn: boolean,
): { readonly status: UpstreamTerminal; readonly usage: OpenAIResponsesUsage | undefined } | null => {
  if (event.type === 'response.completed') {
    captureUpstreamSnapshot(merge, event.response, isFirstTurn);
    return { status: { kind: 'completed' }, usage: event.response.usage ?? undefined };
  }
  if (event.type === 'response.failed') {
    if (merge.lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
      merge.lastSeenModel = event.response.model;
    }
    captureUpstreamSnapshot(merge, event.response, isFirstTurn);
    return { status: { kind: 'failed', response: event.response }, usage: event.response.usage ?? undefined };
  }
  if (event.type === 'response.incomplete') {
    if (merge.lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
      merge.lastSeenModel = event.response.model;
    }
    captureUpstreamSnapshot(merge, event.response, isFirstTurn);
    return { status: { kind: 'incomplete', response: event.response }, usage: event.response.usage ?? undefined };
  }
  return null;
};

const stampServerToolEvent = (
  merge: MergeState,
  outputIndex: number,
  itemId: string,
  event: HostedToolLifecycleEvent,
): Result<OpenAIResponsesStreamEventEx, OperationStreamError> => ok({
  ...event,
  output_index: outputIndex,
  item_id: itemId,
  sequence_number: merge.sequenceNumber++,
} as OpenAIResponsesStreamEventEx);

const attachServerToolItemId = (item: HostedToolOutputItem, id: string): OpenAIResponsesOutputItemEx =>
  ({ ...item, id } as OpenAIResponsesOutputItemEx);

const serverToolStartFrames = (
  merge: MergeState,
  outputIndex: number,
  slot: HostedToolResultSlot,
): Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] => [
  ok({
    type: 'response.output_item.added',
    output_index: outputIndex,
    item: attachServerToolItemId(slot.startItem, slot.id),
    sequence_number: merge.sequenceNumber++,
  } as OpenAIResponsesStreamEventEx),
  ...slot.startEvents.map(event => stampServerToolEvent(merge, outputIndex, slot.id, event)),
];

const serverToolEndFrames = (
  merge: MergeState,
  outputIndex: number,
  slot: HostedToolResultSlot,
  result: HostedToolSlotResult,
): Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] => {
  const doneItem = attachServerToolItemId(result.item, slot.id);
  const frames: Result<OpenAIResponsesStreamEventEx, OperationStreamError>[] = [
    ...result.endEvents.map(event => stampServerToolEvent(merge, outputIndex, slot.id, event)),
    ok({
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: doneItem,
      sequence_number: merge.sequenceNumber++,
    } as OpenAIResponsesStreamEventEx),
  ];
  merge.accumulatedOutput.set(outputIndex, doneItem);
  return frames;
};

const isCallBatchItem = (item: CanonicalOpenAIResponsesInputItem<TextValue>): boolean =>
  item.type === 'function_call' || item.type === 'custom_tool_call';

const isHostedToolCallPayload = (value: unknown): value is OpenAIResponsesHostedToolCallPayload =>
  isJsonObject(value)
  && value.v === SERVER_TOOL_REPLAY_VERSION
  && typeof value.type === 'string'
  && isJsonObject(value.functionCall)
  && value.functionCall.type === 'function_call'
  && typeof value.functionCall.call_id === 'string'
  && typeof value.functionCall.name === 'string'
  && typeof value.functionCall.arguments === 'string'
  && typeof value.functionCall.status === 'string';

const expandServerToolHistory = async (
  items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
  active: readonly ActiveHostedTool[],
  codec: SidecarCodec,
): Promise<CanonicalOpenAIResponsesInputItem<TextValue>[]> => {
  const result: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
  for (let start = 0; start < items.length;) {
    const firstItem = items[start]!;
    if (!isOpenAIResponsesAssistantInputItem(firstItem)) {
      result.push(firstItem);
      start += 1;
      continue;
    }
    let end = start + 1;
    while (end < items.length && isOpenAIResponsesAssistantInputItem(items[end]!)) end += 1;
    const turn = items.slice(start, end);
    start = end;

    const decoded = await Promise.all(turn.flatMap(item =>
      (item.type === 'reasoning' && typeof item.encrypted_content === 'string'
        ? [codec.decode(item.encrypted_content)]
        : [])));
    const replays: OpenAIResponsesHostedToolCallPayload[] = [];
    const content: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
    let decodedIndex = 0;
    for (const item of turn) {
      const value = item.type === 'reasoning' && typeof item.encrypted_content === 'string'
        ? decoded[decodedIndex++]
        : undefined;
      if (value === undefined) {
        content.push(item);
        continue;
      }
      if (!isHostedToolCallPayload(value)) {
        throw new TypeError('Invalid hosted-tool replay data');
      }
      replays.push(value);
    }

    const feedback: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
    let carrierIndex = 0;
    for (const item of content) {
      const candidate = replays[carrierIndex];
      const replay = candidate?.type === item.type ? candidate : undefined;
      if (candidate !== undefined && replay !== undefined) carrierIndex += 1;
      const toolReplay = replay === undefined ? undefined : { data: replay.data };
      let ownedExpansion: { readonly toolName: string; readonly expansion: HostedToolHistoryExpansion } | undefined;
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

const abortedStreamErrorFromSignal = (signal: AbortSignal): OperationStreamError =>
  (signal.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: signal.reason });

const deferHostedCallBatch = async function* (
  reader: StreamReader<OpenAIResponsesStreamEventEx, OperationStreamError>,
  dispatchers: ReadonlyMap<string, HostedToolDispatcher>,
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
  let deferring = false;
  const deferredIndexes = new Set<number>();
  const pending = new Map<number, Result<OpenAIResponsesStreamEventEx, OperationStreamError>[]>();

  try {
    for await (const item of reader) {
      if (!item.ok) {
        for (const batch of pending.values()) yield* batch;
        pending.clear();
        yield item;
        return;
      }
      const event = item.value;
      if (isOpenAIResponsesTerminalEvent(event) || event.type === 'error') {
        for (const batch of pending.values()) yield* batch;
        pending.clear();
        yield item;
        continue;
      }
      if (event.type === 'response.output_item.added') {
        if (event.item.type === 'function_call' && event.item.namespace === undefined && dispatchers.has(event.item.name)) {
          deferring = true;
        }
        if (deferring && (event.item.type === 'function_call' || event.item.type === 'custom_tool_call')) {
          const outputIndex = readSafeJsonInteger(event.output_index);
          if (outputIndex !== undefined) deferredIndexes.add(outputIndex);
        }
      }
      const eventOutputIndex = 'output_index' in event ? readSafeJsonInteger(event.output_index) : undefined;
      if (eventOutputIndex !== undefined && deferredIndexes.has(eventOutputIndex)) {
        const batch = pending.get(eventOutputIndex) ?? [];
        batch.push(item);
        pending.set(eventOutputIndex, batch);
      } else {
        yield item;
      }
    }
  } catch (error) {
    for (const batch of pending.values()) yield* batch;
    throw error;
  }
  for (const batch of pending.values()) yield* batch;
};

const consumeTurnStreaming = async function* (args: {
  readonly reader: StreamReader<OpenAIResponsesStreamEventEx, OperationStreamError>;
  readonly merge: MergeState;
  readonly isFirstTurn: boolean;
  readonly dispatchers: ReadonlyMap<string, HostedToolDispatcher>;
  readonly loopState: HostedToolLoopState;
  readonly active: readonly ActiveHostedTool[];
  readonly currentInput: readonly CanonicalOpenAIResponsesInputItem<TextValue>[];
  readonly toolChoice: OpenAIResponsesToolChoice | null | undefined;
  readonly producerCtx: HostedToolProducerContext;
}): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>, TurnSummary> {
  const { reader, merge, isFirstTurn, dispatchers, loopState, active, currentInput, producerCtx } = args;
  const dispatchedSlots: DispatchedHostedToolSlot[] = [];
  let sawServerToolCall = false;
  let sawClientToolCall = false;
  let sawRejectedHostedCall = false;
  let sawAnswerOutput = false;
  let turnUsage: OpenAIResponsesUsage | undefined;
  let terminalStatus: UpstreamTerminal | undefined;
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;

  const openItems = new Map<number, number>();
  const openItemIds = new Map<number, string>();
  const interceptedByUpstreamIndex = new Map<number, {
    readonly addedItem: OpenAIResponsesOutputFunctionCallEx;
    readonly bufferedEvents: OpenAIResponsesStreamEventEx[];
  }>();

  // Fail-hard contract: never synthesize a fallback model when upstream omits it.
  const ensureModel = (): string => {
    if (merge.lastSeenModel === null) {
      throw new Error('Server-tool shim cannot synthesize an OpenAI Responses envelope because upstream `response.created` did not report a `model` field.');
    }
    return merge.lastSeenModel;
  };

  const stamp = (event: OpenAIResponsesStreamEventEx): Result<OpenAIResponsesStreamEventEx, OperationStreamError> =>
    ok({
      ...event,
      sequence_number: merge.sequenceNumber++,
    } as OpenAIResponsesStreamEventEx);

  for await (const item of deferHostedCallBatch(reader, dispatchers)) {
    if (!item.ok) {
      return {
        dispatchedSlots,
        sawServerToolCall,
        sawClientToolCall,
        sawRejectedHostedCall,
        sawAnswerOutput,
        turnUsage,
        terminalStatus: { kind: 'stream-error', error: item.error },
      };
    }

    const event = item.value;

    if (event.type === 'response.queued' || event.type === 'response.created') {
      const reportedModel = event.response.model;
      if (typeof reportedModel === 'string' && reportedModel.length > 0) merge.lastSeenModel = reportedModel;
      captureUpstreamSnapshot(merge, event.response, isFirstTurn);
      ensureModel();
      if (isFirstTurn) {
        const status = event.type === 'response.queued' ? 'queued' : 'in_progress';
        yield stamp({
          type: event.type,
          response: syntheticPrologueResponse(merge, merge.synthesizedResponseId, ensureModel(), active, status),
        } as OpenAIResponsesStreamEventEx);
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

    const terminal = captureTerminalEvent(event, merge, isFirstTurn);
    if (terminal !== null) {
      terminalStatus = terminal.status;
      turnUsage = terminal.usage;
      continue;
    }

    if (event.type === 'response.output_item.added') {
      const upstreamIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
      const addedItem = event.item;
      if (isNativeHostedToolOrCall(addedItem)) reserveHostedCall(loopState);
      if (addedItem.type === 'function_call' && dispatchers.has(addedItem.name)) {
        interceptedByUpstreamIndex.set(upstreamIndex, {
          addedItem,
          bufferedEvents: [],
        });
        continue;
      }

      if (addedItem.type === 'function_call' || addedItem.type === 'custom_tool_call') sawClientToolCall = true;
      if (addedItem.type !== 'reasoning') sawAnswerOutput = true;

      const downstreamIndex = merge.outputIndex++;
      openItems.set(upstreamIndex, downstreamIndex);
      const wireItemId = (addedItem as { id?: unknown }).id;
      const itemId = typeof wireItemId === 'string' && wireItemId.length > 0
        ? wireItemId
        : addedItem.type === 'message'
          ? createRandomOpenAIResponsesItemId('message')
          : undefined;
      if (itemId !== undefined) openItemIds.set(upstreamIndex, itemId);
      yield stamp({
        type: 'response.output_item.added',
        output_index: downstreamIndex,
        item: itemId !== undefined && wireItemId !== itemId
          ? ({ ...addedItem, id: itemId } as OpenAIResponsesOutputItemEx)
          : addedItem,
      });
      continue;
    }

    if (event.type === 'response.output_item.done') {
      const upstreamIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
      const intercepted = interceptedByUpstreamIndex.get(upstreamIndex);
      if (intercepted !== undefined) {
        if (
          event.item.type !== 'function_call'
          || event.item.name !== intercepted.addedItem.name
          || event.item.call_id !== intercepted.addedItem.call_id
          || event.item.id !== intercepted.addedItem.id
        ) {
          throw new Error('Upstream changed a server-tool function identity before closing its call.');
        }
        interceptedByUpstreamIndex.delete(upstreamIndex);
        const finalDispatcher = event.item.namespace === undefined ? dispatchers.get(event.item.name) : undefined;
        if (finalDispatcher === undefined) {
          const downstreamIndex = merge.outputIndex++;
          const itemId = intercepted.addedItem.id ?? event.item.id;
          const doneItem = itemId === undefined ? event.item : { ...event.item, id: itemId };
          openItems.set(upstreamIndex, downstreamIndex);
          if (itemId !== undefined) openItemIds.set(upstreamIndex, itemId);
          sawClientToolCall = true;
          sawAnswerOutput = true;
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
          merge.accumulatedOutput.set(downstreamIndex, doneItem);
          continue;
        }
        // Several calls may arrive in one batch. Reserve before dispatch so a
        // rejected call neither starts work nor consumes a stream output index.
        if (!allowsHostedCall(args.toolChoice, event.item.name) || !reserveHostedCall(loopState)) {
          sawRejectedHostedCall = true;
          continue;
        }
        const call: InterceptedFunctionCall = {
          functionCall: event.item,
          parsedArguments: parseServerToolArguments(event.item.arguments),
        };
        const slots = finalDispatcher({ intercepted: call, loopState, currentInput, producerCtx });
        sawServerToolCall = true;
        for (const slot of slots) {
          const carrierIndex = merge.outputIndex++;
          const outputIndex = merge.outputIndex++;
          const carrierId = createRandomOpenAIResponsesItemId('reasoning');
          dispatchedSlots.push({ intercepted: call, slot, outputIndex, carrierIndex, carrierId });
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
      const upstreamDoneItemId = (event.item as { id?: unknown }).id;
      const doneItem: OpenAIResponsesOutputItemEx = itemId !== undefined && upstreamDoneItemId !== itemId
        ? ({ ...event.item, id: itemId } as OpenAIResponsesOutputItemEx)
        : event.item;
      yield stamp({ type: 'response.output_item.done', output_index: downstreamIndex, item: doneItem });
      merge.accumulatedOutput.set(downstreamIndex, doneItem);
      continue;
    }

    if (event.type === 'response.function_call_arguments.delta' || event.type === 'response.function_call_arguments.done') {
      const upstreamIndex = readSafeJsonInteger(event.output_index);
      const intercepted = upstreamIndex === undefined ? undefined : interceptedByUpstreamIndex.get(upstreamIndex);
      if (intercepted !== undefined) {
        intercepted.bufferedEvents.push(event);
        continue;
      }
      const rewritten = rewriteOutputIndex(event, openItems, openItemIds, merge);
      if (rewritten !== null) yield stamp(rewritten);
      continue;
    }

    const maybeIndexedForIntercepted = event as OpenAIResponsesStreamEventEx & { output_index?: unknown };
    const maybeInterceptedIndex = readSafeJsonInteger(maybeIndexedForIntercepted.output_index);
    const pending = maybeInterceptedIndex !== undefined
      ? interceptedByUpstreamIndex.get(maybeInterceptedIndex)
      : undefined;
    if (pending !== undefined) {
      pending.bufferedEvents.push(event);
      continue;
    }

    // https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/lib/responses/ResponseAccumulator.ts#L382-L386
    if ((event.type as string) === 'ping' || (event.type as string) === 'keepalive') continue;

    const rewriteResult = rewriteOutputIndex(event, openItems, openItemIds, merge);
    if (rewriteResult !== null) {
      const maybeItemEvent = rewriteResult as OpenAIResponsesStreamEventEx & { output_index?: number; item?: unknown };
      if (
        maybeItemEvent.item !== undefined
        && typeof maybeItemEvent.output_index === 'number'
        && (rewriteResult.type.endsWith('.added') || rewriteResult.type.endsWith('.done'))
      ) {
        merge.accumulatedOutput.set(maybeItemEvent.output_index, maybeItemEvent.item as OpenAIResponsesOutputItemEx);
      }
      yield stamp(rewriteResult);
      continue;
    }

    yield stamp(event);
  }

  if (producerCtx.producer.signal.aborted && terminalStatus === undefined) {
    return {
      dispatchedSlots,
      sawServerToolCall,
      sawClientToolCall,
      sawRejectedHostedCall,
      sawAnswerOutput,
      turnUsage,
      terminalStatus: { kind: 'stream-error', error: abortedStreamErrorFromSignal(producerCtx.producer.signal) },
    };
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
    sawRejectedHostedCall,
    sawAnswerOutput,
    turnUsage,
    terminalStatus,
  };
};

const errorEventFromOperationError = (
  error: Exclude<OperationError<OpenAIResponsesErrorBodyEx>, { readonly kind: 'aborted' }>,
): Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> => {
  if (error.kind === 'transport') {
    throw error.error;
  }
  if (error.kind === 'protocol') {
    return { ...error.error, type: 'error' } as Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>;
  }
  if (error.body.kind === 'json') {
    if (isJsonObject(error.body.value)) {
      return { ...error.body.value, type: 'error' } as Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>;
    }
    return {
      type: 'error',
      code: 'server_error',
      message: JSON.stringify(error.body.value),
      param: null,
    };
  }
  if (error.body.kind === 'text' && error.body.text.length > 0) {
    return {
      type: 'error',
      code: 'server_error',
      message: error.body.text,
      param: null,
    };
  }
  if (error.body.kind === 'bytes' && error.body.bytes.byteLength > 0) {
    return {
      type: 'error',
      code: 'server_error',
      message: formatBufferedBodySnippet(error.body),
      param: null,
    };
  }
  return {
    type: 'error',
    code: 'server_error',
    message: `Upstream returned HTTP ${error.head.status}`,
    param: null,
  };
};

const responseErrorFromEvent = (
  event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>,
): OpenAIResponsesErrorEx | null => {
  const { type: _type, sequence_number: _sequenceNumber, ...fields } = event;
  const payload = ('error' in fields && isJsonObject(fields.error)
    ? fields.error
    : fields) as OpenAIResponsesErrorPayload;
  return typeof payload.code === 'string' ? { ...payload, code: payload.code, message: payload.message } : null;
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
  active: readonly ActiveHostedTool[],
): Result<OpenAIResponsesStreamEventEx, OperationStreamError> => {
  if (state.lastSeenModel === null) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses terminal envelope before upstream `response.created` reports a model.');
  }
  if (state.upstreamResponseSnapshot === undefined) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses terminal envelope before upstream `response.created` is captured.');
  }
  const output = materializeAccumulatedOutput(state);
  const usage = state.accumulatedUsage;
  const frame = SYNTHESIZED_TERMINAL_FRAME[kind.kind];
  const snapshot = state.upstreamResponseSnapshot;
  const restoredTools = restoreEchoedTools(state.firstTurnEchoedTools ?? snapshot.tools, active);
  const restoredToolChoice = restoreEchoedToolChoice(state.firstTurnEchoedToolChoice, active);
  const restoredMaxToolCalls = state.firstTurnEchoedMaxToolCalls;
  const { tool_choice: _ignoredToolChoice, max_tool_calls: _ignoredMaxToolCalls, ...baseSnapshot } = snapshot;
  return ok({
    type: frame.type,
    sequence_number: state.sequenceNumber++,
    response: {
      ...baseSnapshot,
      id: state.synthesizedResponseId,
      object: 'response',
      model: state.lastSeenModel,
      status: frame.status,
      output,
      ...(restoredTools !== undefined ? { tools: restoredTools } : {}),
      ...(restoredToolChoice !== undefined ? { tool_choice: restoredToolChoice } : {}),
      ...(restoredMaxToolCalls !== undefined ? { max_tool_calls: restoredMaxToolCalls } : {}),
      ...(usage !== undefined ? { usage } : {}),
      ...(kind.kind === 'failed' ? { error: kind.error } : {}),
      ...(kind.kind === 'incomplete' ? { incomplete_details: kind.incompleteDetails } : {}),
    },
  } as OpenAIResponsesStreamEventEx);
};

async function* materializeServerToolItems(
  dispatchedSlots: readonly DispatchedHostedToolSlot[],
  merge: MergeState,
  codec: SidecarCodec,
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>, boolean> {
  for (const { intercepted, slot, outputIndex, carrierIndex, carrierId } of dispatchedSlots) {
    const lifecycle = slot.run();
    let step = await lifecycle.next();
    while (!step.done) {
      yield stampServerToolEvent(merge, outputIndex, slot.id, step.value);
      step = await lifecycle.next();
    }
    if ('aborted' in step.value) {
      const abortedErr: OperationStreamError = step.value.reason === undefined
        ? { kind: 'aborted' }
        : { kind: 'aborted', reason: step.value.reason };
      yield err(abortedErr);
      return true;
    }
    const slotResult = step.value;
    const replayItem: OpenAIResponsesOutputItemEx = {
      type: 'reasoning',
      id: carrierId,
      summary: [],
      encrypted_content: await codec.encode({
        v: SERVER_TOOL_REPLAY_VERSION,
        type: slotResult.item.type,
        functionCall: intercepted.functionCall,
        ...(slotResult.replayData === undefined ? {} : { data: slotResult.replayData }),
      }),
    };
    merge.accumulatedOutput.set(carrierIndex, replayItem);
    yield ok({
      type: 'response.output_item.done',
      output_index: carrierIndex,
      item: replayItem,
      sequence_number: merge.sequenceNumber++,
    });
    yield* serverToolEndFrames(merge, outputIndex, slot, slotResult);
  }
  return false;
}

const HOSTED_TOOL_REGISTRATIONS: readonly HostedToolRegistration[] = [
  webSearchHostedTool,
  imageGenerationHostedTool,
];

export const prepareOpenAIResponsesHostedToolsRequest = async (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  model: UpstreamModel,
  scope: Pick<Scope, 'signal'> & { readonly services: GatewayServices },
  targetApi: ChatTargetApi,
): Promise<
  | { readonly kind: 'inactive' }
  | { readonly kind: 'error'; readonly error: Err<OperationError<OpenAIResponsesErrorBodyEx>> }
  | {
    readonly kind: 'active';
    readonly active: readonly ActiveHostedTool[];
    readonly canonicalInput: readonly CanonicalOpenAIResponsesInputItem<TextValue>[];
    readonly replayCodec: SidecarCodec;
    readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  }
> => {
  const active: ActiveHostedTool[] = [];
  const preparedTools: Array<Extract<HostedToolPrepareResult, { readonly type: 'active' }>> = [];
  let workingPayload = payload;

  // Validate the original request before any hosted rewrite changes the
  // tool-array indexes used in error paths.
  for (const prepareTool of HOSTED_TOOL_REGISTRATIONS) {
    const prepared = await prepareTool({
      payload: workingPayload,
      model,
      scope,
      targetApi,
    });
    if (prepared.type === 'inactive') continue;
    if (prepared.type === 'invalid-request') {
      return {
        kind: 'error',
        error: openaiResponsesInputError({
          message: prepared.message,
          param: prepared.param,
          code: prepared.code === undefined ? 'invalid_request_error' : prepared.code,
          ...(prepared.errorType !== undefined ? { errorType: prepared.errorType } : {}),
        }),
      };
    }
    if (prepared.payload !== undefined) workingPayload = prepared.payload;
    preparedTools.push(prepared);
  }

  if (preparedTools.length === 0) return { kind: 'inactive' };
  for (const prepared of preparedTools) {
    const currentTools = Array.isArray(workingPayload.tools) ? workingPayload.tools : [];
    const toolName = resolveServerToolName(
      prepared.baseToolName,
      currentTools,
      workingPayload.input,
      workingPayload.tool_choice,
    );
    const { hosted } = prepared;
    const choice = workingPayload.tool_choice;
    let helperFunctionChoice:
      | { readonly original: Exclude<OpenAIResponsesToolChoice, string>; readonly rewritten: Exclude<OpenAIResponsesToolChoice, string> }
      | undefined;

    if (hosted !== undefined && toolName !== prepared.baseToolName && typeof choice === 'object' && choice !== null) {
      const clientOwnsName = currentTools.some(tool =>
        (tool.type === 'function' || tool.type === 'custom')
        && tool.name === prepared.baseToolName
        && (!('namespace' in tool) || tool.namespace === undefined))
        || historicalClientCallableUsesName(prepared.baseToolName, workingPayload.input);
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
      const rewrite = rewriteHostedDeclarations(workingPayload, hosted, toolName);
      canonicalHostedTool = await unspillAllLazyText(rewrite.canonicalTopLevelHostedTool, scope.services.fileStore);
      workingPayload = rewrite.payload;
    }
    const originalToolChoice = helperFunctionChoice?.original ?? hostedToolChoiceToRestore(choice, hosted, toolName);
    if (helperFunctionChoice !== undefined) {
      workingPayload = { ...workingPayload, tool_choice: helperFunctionChoice.rewritten };
    }
    active.push({ ...prepared, toolName, canonicalHostedTool, originalToolChoice });
  }

  if (workingPayload.tool_choice !== undefined) {
    const rewrittenToolChoice = rewriteHostedToolChoice(workingPayload.tool_choice, active);
    if (rewrittenToolChoice !== workingPayload.tool_choice) {
      workingPayload = { ...workingPayload, tool_choice: rewrittenToolChoice };
    }
  }

  const canonicalInput = workingPayload.input;
  const replayCodec = sidecarCodecFactoryFor(scope.services.auth).codecFor(SidecarDomain.OpenAIResponsesHostedToolCall);
  const expandedInput = await expandServerToolHistory(canonicalInput, active, replayCodec);
  return {
    kind: 'active',
    active,
    canonicalInput,
    replayCodec,
    payload: { ...workingPayload, input: expandedInput },
  };
};

export const runOpenAIResponsesHostedToolsStage = defineStep({
  name: 'gateway:openai-responses:run-hosted-tools',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      action: required<OpenAIResponsesAction>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    },
  },
  response: {
    needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
    provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'openaiResponses'>>(),
  },
  execute: async (req, scope) => {
    const targetApi = openaiResponsesTargetPicker.pick(req.model.endpoints);
    const prepared = await prepareOpenAIResponsesHostedToolsRequest(req.payload, req.model, scope, targetApi);
    if (prepared.kind === 'inactive') return await scope.next(req);
    if (prepared.kind === 'error') {
      return { response: prepared.error };
    }

    const { active, canonicalInput, replayCodec, payload: turn1Payload } = prepared;
    const turn1Req = { ...req, payload: turn1Payload };

    // Native compaction returns a compacted snapshot that may echo recent
    // history items; only request-side hosted-tool rewriting applies.
    if (req.action === 'compact') {
      return await scope.next(turn1Req);
    }

    const hostedActive = active.filter(
      (entry): entry is ActiveHostedTool & { readonly hosted: HostedToolDispatchSpec } =>
        entry.hosted !== undefined,
    );
    if (hostedActive.length === 0) return await scope.next(turn1Req);

    const dispatchers = new Map<string, HostedToolDispatcher>();
    for (const entry of hostedActive) dispatchers.set(entry.toolName, entry.hosted.dispatcher);

    const firstRes = await scope.next(turn1Req);
    if (!firstRes.response.ok) return firstRes;

    const { head: firstHead, body: firstStream } = firstRes.response.value;
    const demoteForcedServerToolChoiceAfterFirstTurn = isForcedServerToolChoice(
      turn1Payload.tool_choice,
      dispatchers,
    );
    const initialRemainingToolCalls = readSafeJsonInteger(turn1Payload.max_tool_calls);

    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, OperationStreamError>> {
        const turn1Reader = producer.open(firstStream);
        const activeReaders = new Set<StreamReader<OpenAIResponsesStreamEventEx, OperationStreamError>>([turn1Reader]);
        const activeCalls = new Set<Promise<unknown>>();

        const trackCall = <T>(call: Promise<T>): Promise<T> => {
          activeCalls.add(call);
          return call;
        };

        const releaseCall = (call: Promise<unknown>): void => {
          if (!activeCalls.delete(call)) return;
          producer.cancel(call);
        };

        const openSubRequest = async <I, O>(
          entry: CompiledPipeline<I, O, GatewayServices>,
          subReq: I,
        ): Promise<HostedToolSubRequestHandle<O>> => {
          const call = trackCall(
            producer.run(entry, subReq, producer.services.subRequestServices()),
          );
          try {
            const response = await call;
            return {
              response,
              release: () => releaseCall(call),
            };
          } catch (error) {
            releaseCall(call);
            throw error;
          }
        };

        const producerCtx: HostedToolProducerContext = {
          producer,
          openSubRequest,
          runSubRequest: async <I, O>(entry: CompiledPipeline<I, O, GatewayServices>, subReq: I): Promise<O> => {
            const opened = await openSubRequest(entry, subReq);
            try {
              return opened.response;
            } finally {
              opened.release();
            }
          },
        };

        const merge = createMergeState();
        const loopState: HostedToolLoopState = {
          iterationCount: 1,
          remainingToolCalls: initialRemainingToolCalls,
        };

        let currentPayload = turn1Payload;
        let currentReader: StreamReader<OpenAIResponsesStreamEventEx, OperationStreamError> | null = turn1Reader;
        let currentNextCall: Promise<unknown> | null = null;
        let isFirstTurn = true;

        try {
          while (true) {
            const activeTurnReader = currentReader!;
            let turn: TurnSummary;
            try {
              turn = yield* consumeTurnStreaming({
                reader: activeTurnReader,
                merge,
                isFirstTurn,
                dispatchers,
                loopState,
                active,
                currentInput: currentPayload.input,
                toolChoice: currentPayload.tool_choice,
                producerCtx,
              });
            } finally {
              if (currentNextCall !== null) {
                releaseCall(currentNextCall);
                currentNextCall = null;
              }
              activeTurnReader.discard();
              activeReaders.delete(activeTurnReader);
              currentReader = null;
            }

            merge.accumulatedUsage = sumOpenAIResponsesUsage(merge.accumulatedUsage, turn.turnUsage);
            isFirstTurn = false;

            if (turn.terminalStatus.kind === 'stream-error') {
              const streamErr = turn.terminalStatus.error;
              if (isAbortedOperationStreamError(streamErr) || producer.signal.aborted || merge.lastSeenModel === null) {
                yield err(streamErr);
                return;
              }
              const errObj = operationStreamErrorToError(streamErr);
              const failure: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> = {
                type: 'error',
                code: 'server_error',
                message: `Upstream stream failed mid-response: ${openaiResponsesStreamErrorMessage(streamErr)}`,
                param: null,
                provider_specific_fields: internalDebugErrorFields(toInternalDebugError(errObj)),
                sequence_number: merge.sequenceNumber++,
              };
              yield ok(failure);
              yield synthesizeTerminalEnvelope(merge, {
                kind: 'failed',
                error: responseErrorFromEvent(failure),
              }, active);
              return;
            }

            if (producer.signal.aborted) {
              yield err(abortedStreamErrorFromSignal(producer.signal));
              return;
            }

            if (turn.terminalStatus.kind === 'failed') {
              if (turn.sawServerToolCall && (yield* materializeServerToolItems(turn.dispatchedSlots, merge, replayCodec))) {
                return;
              }
              yield synthesizeTerminalEnvelope(merge, {
                kind: 'failed',
                error: turn.terminalStatus.response.error,
              }, active);
              return;
            }

            if (turn.terminalStatus.kind === 'incomplete') {
              if (turn.sawServerToolCall && (yield* materializeServerToolItems(turn.dispatchedSlots, merge, replayCodec))) {
                return;
              }
              yield synthesizeTerminalEnvelope(merge, {
                kind: 'incomplete',
                incompleteDetails: turn.terminalStatus.response.incomplete_details,
              }, active);
              return;
            }

            if (turn.terminalStatus.kind === 'error') {
              if (turn.sawServerToolCall) yield* materializeServerToolItems(turn.dispatchedSlots, merge, replayCodec);
              return;
            }

            if (turn.terminalStatus.kind === 'bare-error-pre-shell') {
              yield synthesizeTerminalEnvelope(merge, {
                kind: 'failed',
                error: turn.terminalStatus.error,
              }, active);
              return;
            }

            if (!turn.sawServerToolCall && !turn.sawClientToolCall) {
              if (turn.sawRejectedHostedCall && !turn.sawAnswerOutput) {
                const failure: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> = {
                  type: 'error',
                  code: 'server_error',
                  message: 'Upstream model only invoked disallowed hosted tools and produced no answer.',
                  param: null,
                  sequence_number: merge.sequenceNumber++,
                };
                yield ok(failure);
                yield synthesizeTerminalEnvelope(merge, {
                  kind: 'failed',
                  error: responseErrorFromEvent(failure),
                }, active);
                return;
              }
              yield synthesizeTerminalEnvelope(merge, { kind: 'completed' }, active);
              return;
            }

            if (yield* materializeServerToolItems(turn.dispatchedSlots, merge, replayCodec)) return;
            if (turn.sawClientToolCall) {
              yield synthesizeTerminalEnvelope(merge, { kind: 'completed' }, active);
              return;
            }

            const nextCanonicalInput: CanonicalOpenAIResponsesInputItem<TextValue>[] = [
              ...canonicalInput,
              ...materializeAccumulatedOutput(merge).map(item => item as CanonicalOpenAIResponsesInputItem<TextValue>),
            ];
            const nextExpandedInput = await expandServerToolHistory(nextCanonicalInput, active, replayCodec);

            let nextPayload: CanonicalOpenAIResponsesPayload<TextValue>;
            if (loopState.remainingToolCalls !== undefined && loopState.remainingToolCalls <= 0) {
              nextPayload = afterHostedBudget({ ...currentPayload, input: nextExpandedInput }, dispatchers);
            } else {
              const { max_tool_calls: _priorMax, ...withoutMax } = currentPayload;
              // https://developers.openai.com/api/reference/resources/responses/methods/create
              const nextToolChoice = demoteForcedServerToolChoiceAfterFirstTurn
                ? (typeof currentPayload.tool_choice === 'object' && currentPayload.tool_choice?.type === 'allowed_tools'
                    ? { ...currentPayload.tool_choice, mode: 'auto' as const }
                    : 'auto' as const)
                : currentPayload.tool_choice;
              nextPayload = {
                ...withoutMax,
                input: nextExpandedInput,
                ...(loopState.remainingToolCalls !== undefined ? { max_tool_calls: loopState.remainingToolCalls } : {}),
                ...(nextToolChoice !== undefined ? { tool_choice: nextToolChoice } : {}),
              };
            }

            currentPayload = nextPayload;
            loopState.iterationCount += 1;

            if (producer.signal.aborted) {
              yield err(abortedStreamErrorFromSignal(producer.signal));
              return;
            }
            const nextCall = trackCall(producer.next({ ...turn1Req, payload: nextPayload }));
            currentNextCall = nextCall;
            let nextRes: Awaited<typeof nextCall>;
            try {
              nextRes = await nextCall;
            } catch (panic) {
              // Explicitly cancel the rejected child call before propagating
              // the later-round panic as a stream panic.
              releaseCall(nextCall);
              currentNextCall = null;
              throw panic;
            }

            if (producer.signal.aborted) {
              releaseCall(nextCall);
              currentNextCall = null;
              yield err(abortedStreamErrorFromSignal(producer.signal));
              return;
            }

            if (!nextRes.response.ok) {
              releaseCall(nextCall);
              currentNextCall = null;
              const opError = nextRes.response.error;
              if (opError.kind === 'aborted') {
                const abortedErr: OperationStreamError = opError.reason === undefined
                  ? { kind: 'aborted' }
                  : { kind: 'aborted', reason: opError.reason };
                yield err(abortedErr);
                return;
              }
              const event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> = {
                ...errorEventFromOperationError(opError),
                sequence_number: merge.sequenceNumber++,
              };
              yield ok(event);
              yield synthesizeTerminalEnvelope(merge, {
                kind: 'failed',
                error: responseErrorFromEvent(event),
              }, active);
              return;
            }

            const nextReader = producer.open(nextRes.response.value.body);
            activeReaders.add(nextReader);
            currentReader = nextReader;
          }
        } finally {
          // Cancel active child calls before discarding readers so leaf
          // upstream I/O observes `signal.aborted === true` synchronously
          // before stream teardown drains.
          for (const call of [...activeCalls]) {
            activeCalls.delete(call);
            producer.cancel(call);
          }
          for (const r of activeReaders) r.discard();
          activeReaders.clear();
        }
      })(), { moveResources: [firstStream] });

    return {
      ...firstRes,
      response: operationOk(firstHead, wrappedStream),
    };
  },
});
