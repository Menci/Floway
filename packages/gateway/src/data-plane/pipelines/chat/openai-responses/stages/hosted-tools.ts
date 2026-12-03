import { jsonrepair } from 'jsonrepair';

import { imageGenerationServerTool } from './hosted-tools/image-generation.ts';
import type {
  DispatchedServerToolSlot,
  InterceptedFunctionCall,
  ServerToolDispatcher,
  ServerToolHostedDispatch,
  ServerToolLifecycleEvent,
  ServerToolLoopState,
  ServerToolOutputItem,
  ServerToolPrepareResult,
  ServerToolRegistration,
  ServerToolResultSlot,
  ServerToolSlotResult,
} from './hosted-tools/types.ts';
import { webSearchServerTool } from './hosted-tools/web-search.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import type {
  ChatTargetApi,
  GatewaySubRequestEntries,
  SelectedCandidate,
  UsageEntry,
} from '../../../common/facts.ts';
import { SidecarDomain } from '../../../common/lib/sidecar-codec.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { combineUsageEntries } from '../../common/lib/compact.ts';
import {
  DEFAULT_MAX_COLLECTED_RESPONSE_BYTES,
  estimateJsonValueBytes,
} from '../../common/lib/json-bytes.ts';
import type { HttpResponseFact, HttpStreamError } from '@floway-dev/http';
import {
  optional,
  required,
  type Deferred,
  type Result,
  type StreamCursor,
} from '@floway-dev/pipeline';
import {
  finiteJsonNumberValue,
  isJsonObject,
  type JsonObject,
  type ProtocolStreamError,
} from '@floway-dev/protocols/common';
import {
  createRandomOpenAIResponsesItemId,
  isOpenAIResponsesAssistantInputItem,
  isOpenAIResponsesTerminalEvent,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesErrorEx,
  type OpenAIResponsesErrorPayload,
  type OpenAIResponsesHostedTool,
  type OpenAIResponsesOutputFunctionCallEx,
  type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
  type OpenAIResponsesTool,
  type OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';
import type { SidecarCodec } from '@floway-dev/translate';
import type { ProtocolError, UpstreamOutcome } from '@floway-dev/upstream';

const SERVER_TOOL_REPLAY_VERSION = 1;

interface MergeUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens: number };
  output_tokens_details?: { reasoning_tokens: number };
}

interface MergeState {
  sequenceNumber: number;
  outputIndex: number;
  accumulatedOutput: Map<number, OpenAIResponsesOutputItemEx>;
  accumulatedUsage: MergeUsage;
  lastSeenModel: string | null;
  synthesizedResponseId: string;
  upstreamResponseSnapshot: OpenAIResponsesResultEx | undefined;
  bufferedBytes: number;
}

interface OpenAIResponsesHostedToolCallPayload {
  readonly v: 1;
  readonly type: string;
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly data?: unknown;
}

type ActiveServerTool = Extract<ServerToolPrepareResult, { type: 'active' }> & {
  readonly toolName: string;
  readonly canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
  readonly originalToolChoice: Exclude<OpenAIResponsesToolChoice, string> | undefined;
};

type UpstreamTerminal =
  | { readonly kind: 'completed' }
  | { readonly kind: 'incomplete'; readonly response: OpenAIResponsesResultEx }
  | { readonly kind: 'failed'; readonly response: OpenAIResponsesResultEx }
  | { readonly kind: 'error'; readonly event: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> }
  | { readonly kind: 'err'; readonly error: ProtocolStreamError<HttpStreamError> };

interface TurnSummary {
  readonly dispatchedSlots: readonly DispatchedServerToolSlot[];
  readonly sawServerToolCall: boolean;
  readonly sawClientToolCall: boolean;
  readonly turnUsage: MergeUsage;
  readonly terminalStatus: UpstreamTerminal;
}

const createMergeState = (): MergeState => ({
  sequenceNumber: 0,
  outputIndex: 0,
  accumulatedOutput: new Map(),
  accumulatedUsage: {},
  lastSeenModel: null,
  synthesizedResponseId: `resp_shim_${crypto.randomUUID().replace(/-/g, '')}`,
  upstreamResponseSnapshot: undefined,
  bufferedBytes: 0,
});

const materializeAccumulatedOutput = (state: MergeState): OpenAIResponsesOutputItemEx[] =>
  [...state.accumulatedOutput.keys()]
    .sort((a, b) => a - b)
    .map(k => state.accumulatedOutput.get(k)!);

const sumUsage = (a: MergeUsage, b: MergeUsage): MergeUsage => {
  const out: MergeUsage = {};
  const sumScalar = (key: 'input_tokens' | 'output_tokens' | 'total_tokens') => {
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
      ) return selector;
      const type = selector.type;
      const entry = active.find(item => item.hosted?.hostedTypes.includes(type));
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
  dispatchers: ReadonlyMap<string, ServerToolDispatcher>,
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

const resolveServerToolName = (
  baseName: string,
  tools: readonly OpenAIResponsesTool[],
  input: readonly CanonicalOpenAIResponsesInputItem[],
  choice?: OpenAIResponsesToolChoice | null,
): string => {
  const MAX_NAME_RESOLUTION_ATTEMPTS = 1000;
  const taken = new Set<string>();
  const reserveTools = (inventory: readonly OpenAIResponsesTool[]) => {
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

const historicalClientCallableUsesName = (name: string, input: readonly CanonicalOpenAIResponsesInputItem[]): boolean =>
  input.some(item => {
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

const parseServerToolArguments = (argumentsJson: string): Record<string, unknown> | null => {
  if (argumentsJson === '') return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonrepair(argumentsJson));
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  return parsed as Record<string, unknown>;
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
  const indexed = event as OpenAIResponsesStreamEventEx & { output_index?: unknown; item_id?: unknown };
  if (typeof indexed.output_index !== 'number') return null;
  let downstreamIndex = openItems.get(indexed.output_index);
  if (downstreamIndex === undefined) {
    downstreamIndex = merge.outputIndex++;
    openItems.set(indexed.output_index, downstreamIndex);
  }
  const downstreamItemId = openItemIds.get(indexed.output_index);
  return {
    ...event,
    output_index: downstreamIndex,
    ...(typeof indexed.item_id === 'string' && downstreamItemId !== undefined ? { item_id: downstreamItemId } : {}),
  } as OpenAIResponsesStreamEventEx;
};

const attachServerToolItemId = (item: ServerToolOutputItem, id: string): OpenAIResponsesOutputItemEx =>
  ({ ...item, id } as OpenAIResponsesOutputItemEx);

const stampServerToolEvent = (
  merge: MergeState,
  outputIndex: number,
  itemId: string,
  event: ServerToolLifecycleEvent,
): OpenAIResponsesStreamEventEx => ({
  ...event,
  output_index: outputIndex,
  item_id: itemId,
  sequence_number: merge.sequenceNumber++,
} as OpenAIResponsesStreamEventEx);

const serverToolStartEvents = (
  merge: MergeState,
  outputIndex: number,
  slot: ServerToolResultSlot,
): OpenAIResponsesStreamEventEx[] => [
  {
    type: 'response.output_item.added',
    output_index: outputIndex,
    item: attachServerToolItemId(slot.startItem, slot.id),
    sequence_number: merge.sequenceNumber++,
  } as OpenAIResponsesStreamEventEx,
  ...slot.startEvents.map(event => stampServerToolEvent(merge, outputIndex, slot.id, event)),
];

const serverToolEndEvents = (
  merge: MergeState,
  outputIndex: number,
  slot: ServerToolResultSlot,
  result: ServerToolSlotResult,
  maxBufferBytes: number,
): OpenAIResponsesStreamEventEx[] => {
  const doneItem = attachServerToolItemId(result.item, slot.id);
  merge.accumulatedOutput.set(outputIndex, doneItem);
  merge.bufferedBytes += estimateJsonValueBytes(doneItem, maxBufferBytes - merge.bufferedBytes + 1);
  return [
    ...result.endEvents.map(event => stampServerToolEvent(merge, outputIndex, slot.id, event)),
    {
      type: 'response.output_item.done',
      output_index: outputIndex,
      item: doneItem,
      sequence_number: merge.sequenceNumber++,
    } as OpenAIResponsesStreamEventEx,
  ];
};

const isCallBatchItem = (item: CanonicalOpenAIResponsesInputItem): boolean =>
  item.type === 'function_call' || item.type === 'custom_tool_call';

const expandServerToolHistory = async (
  items: readonly CanonicalOpenAIResponsesInputItem[],
  active: readonly ActiveServerTool[],
  codec: SidecarCodec,
): Promise<CanonicalOpenAIResponsesInputItem[]> => {
  const result: CanonicalOpenAIResponsesInputItem[] = [];
  for (let start = 0; start < items.length;) {
    if (!isOpenAIResponsesAssistantInputItem(items[start]!)) {
      result.push(items[start++]!);
      continue;
    }
    let end = start + 1;
    while (end < items.length && isOpenAIResponsesAssistantInputItem(items[end]!)) end++;
    const turn = items.slice(start, end);
    start = end;

    const decoded = await Promise.all(turn.flatMap(item =>
      item.type === 'reasoning' && typeof item.encrypted_content === 'string'
        ? [codec.decode(item.encrypted_content)]
        : []));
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
      replays.push(value as unknown as OpenAIResponsesHostedToolCallPayload);
    }

    const feedback: CanonicalOpenAIResponsesInputItem[] = [];
    let carrierIndex = 0;
    for (const item of content) {
      const candidate = replays[carrierIndex];
      const replay = candidate?.type === item.type ? candidate : undefined;
      if (candidate !== undefined && replay !== undefined) carrierIndex++;
      const toolReplay = replay === undefined ? undefined : { data: replay.data };
      let ownedExpansion: { readonly toolName: string; readonly expansion: NonNullable<ReturnType<NonNullable<ActiveServerTool['expandHistoryItem']>>> } | undefined;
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

const bufferOverflowError = (): ProtocolStreamError<HttpStreamError> => ({
  kind: 'protocol',
  cause: new Error('OpenAI Responses hosted-tool buffer exceeded maximum size.'),
});

const deferHostedCallBatch = async function* (
  cursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>,
  dispatchers: ReadonlyMap<string, ServerToolDispatcher>,
  maxBufferBytes: number,
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>> {
  let deferring = false;
  const deferredIndexes = new Set<number>();
  const pending = new Map<number, OpenAIResponsesStreamEventEx[]>();
  let pendingBytes = 0;

  for await (const item of cursor) {
    if (!item.ok) {
      for (const batch of pending.values()) {
        for (const event of batch) yield { ok: true, value: event };
      }
      pending.clear();
      yield item;
      return;
    }

    const event = item.value;
    if (isOpenAIResponsesTerminalEvent(event) || event.type === 'error') {
      for (const batch of pending.values()) {
        for (const buffered of batch) yield { ok: true, value: buffered };
      }
      pending.clear();
      pendingBytes = 0;
      yield item;
      continue;
    }

    if (event.type === 'response.output_item.added') {
      if (event.item.type === 'function_call' && event.item.namespace === undefined && dispatchers.has(event.item.name)) {
        deferring = true;
      }
      if (deferring && (event.item.type === 'function_call' || event.item.type === 'custom_tool_call')) {
        deferredIndexes.add(event.output_index);
      }
    }
    if ('output_index' in event && typeof event.output_index === 'number' && deferredIndexes.has(event.output_index)) {
      pendingBytes += estimateJsonValueBytes(event, maxBufferBytes - pendingBytes + 1);
      if (pendingBytes > maxBufferBytes) {
        yield { ok: false, error: bufferOverflowError() };
        return;
      }
      const batch = pending.get(event.output_index) ?? [];
      batch.push(event);
      pending.set(event.output_index, batch);
    } else {
      yield item;
    }
  }

  for (const batch of pending.values()) {
    for (const buffered of batch) yield { ok: true, value: buffered };
  }
};

type SynthesizedTerminal =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly error: OpenAIResponsesResultEx['error'] }
  | { readonly kind: 'incomplete'; readonly incompleteDetails: OpenAIResponsesResultEx['incomplete_details'] };

const SYNTHESIZED_TERMINAL_EVENT: Readonly<Record<
  SynthesizedTerminal['kind'],
  { readonly type: 'response.completed' | 'response.failed' | 'response.incomplete'; readonly status: OpenAIResponsesResultEx['status'] }
>> = {
  completed: { type: 'response.completed', status: 'completed' },
  failed: { type: 'response.failed', status: 'failed' },
  incomplete: { type: 'response.incomplete', status: 'incomplete' },
};

const synthesizeTerminalEvent = (
  state: MergeState,
  kind: SynthesizedTerminal,
  active: readonly ActiveServerTool[],
): OpenAIResponsesStreamEventEx => {
  if (state.lastSeenModel === null || state.upstreamResponseSnapshot === undefined) {
    throw new Error('Server-tool shim cannot synthesize an OpenAI Responses terminal envelope before upstream response.created is captured.');
  }
  const output = materializeAccumulatedOutput(state);
  const usage = usageForWire(state);
  const frame = SYNTHESIZED_TERMINAL_EVENT[kind.kind];
  const snapshot = state.upstreamResponseSnapshot;
  const restoredTools = restoreEchoedTools(snapshot.tools, active);
  const restoredToolChoice = restoreEchoedToolChoice(snapshot.tool_choice, active);
  return {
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
  } as OpenAIResponsesStreamEventEx;
};

const notificationFromProtocolError = (error: ProtocolError, status: number): JsonObject => {
  if (isJsonObject(error.body)) {
    return { ...error.body, type: 'error' };
  }
  const message = typeof error.body === 'string'
    ? error.body || `Upstream request failed with status ${status}.`
    : JSON.stringify(error.body);
  return {
    type: 'error',
    code: status >= 500 ? 'server_error' : 'invalid_request_error',
    message,
    param: null,
  };
};

const responseErrorFromNotification = (notification: JsonObject): OpenAIResponsesErrorEx => {
  const payload = (isJsonObject(notification.error) ? notification.error : notification) as unknown as OpenAIResponsesErrorPayload;
  return {
    ...payload,
    code: typeof payload.code === 'string' ? payload.code : 'server_error',
    message: typeof payload.message === 'string' ? payload.message : 'Upstream request failed.',
  };
};

const consumeTurnStreaming = async function* (
  cursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>,
  merge: MergeState,
  isFirstTurn: boolean,
  dispatchers: ReadonlyMap<string, ServerToolDispatcher>,
  loopState: ServerToolLoopState,
  active: readonly ActiveServerTool[],
  liveInput: readonly CanonicalOpenAIResponsesInputItem[],
  maxBufferBytes: number,
): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, TurnSummary> {
  const dispatchedSlots: DispatchedServerToolSlot[] = [];
  let sawServerToolCall = false;
  let sawClientToolCall = false;
  let turnUsage: MergeUsage = {};
  let errorEvent: Extract<OpenAIResponsesStreamEventEx, { type: 'error' }> | undefined;
  let terminalStatus: UpstreamTerminal | undefined;

  const openItems = new Map<number, number>();
  const openItemIds = new Map<number, string>();
  const interceptedByUpstreamIndex = new Map<number, {
    readonly addedItem: OpenAIResponsesOutputFunctionCallEx;
    readonly reservedOutputIndex: number;
    readonly bufferedEvents: OpenAIResponsesStreamEventEx[];
  }>();
  let interceptedBytes = 0;

  const ensureModel = (): string => {
    if (merge.lastSeenModel === null) {
      throw new Error('Server-tool shim cannot synthesize an OpenAI Responses envelope because upstream response.created did not report a model field.');
    }
    return merge.lastSeenModel;
  };

  const stamp = (event: OpenAIResponsesStreamEventEx): Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>> => ({
    ok: true,
    value: {
      ...event,
      sequence_number: merge.sequenceNumber++,
    } as OpenAIResponsesStreamEventEx,
  });

  for await (const item of deferHostedCallBatch(cursor, dispatchers, maxBufferBytes)) {
    if (!item.ok) {
      terminalStatus = { kind: 'err', error: item.error };
      break;
    }

    const event = item.value;
    if (event.type === 'response.queued' || event.type === 'response.created') {
      const reportedModel = event.response.model;
      if (typeof reportedModel === 'string' && reportedModel.length > 0) merge.lastSeenModel = reportedModel;
      merge.upstreamResponseSnapshot = event.response;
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

    if (event.type === 'response.completed') {
      merge.upstreamResponseSnapshot = event.response;
      terminalStatus = { kind: 'completed' };
      turnUsage = usageOf(event.response.usage);
      continue;
    }

    if (event.type === 'response.failed') {
      if (merge.lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
        merge.lastSeenModel = event.response.model;
      }
      merge.upstreamResponseSnapshot = event.response;
      terminalStatus = { kind: 'failed', response: event.response };
      turnUsage = usageOf(event.response.usage);
      continue;
    }

    if (event.type === 'response.incomplete') {
      if (merge.lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
        merge.lastSeenModel = event.response.model;
      }
      merge.upstreamResponseSnapshot = event.response;
      terminalStatus = { kind: 'incomplete', response: event.response };
      turnUsage = usageOf(event.response.usage);
      continue;
    }

    if (event.type === 'response.output_item.added') {
      const upstreamIndex = event.output_index;
      const addedItem = event.item;
      if (addedItem.type === 'function_call' && dispatchers.has(addedItem.name)) {
        interceptedByUpstreamIndex.set(upstreamIndex, {
          addedItem,
          reservedOutputIndex: merge.outputIndex++,
          bufferedEvents: [],
        });
        continue;
      }

      if (addedItem.type === 'function_call' || addedItem.type === 'custom_tool_call') sawClientToolCall = true;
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
          ? { ...addedItem, id: itemId } as OpenAIResponsesOutputItemEx
          : addedItem,
      });
      continue;
    }

    if (event.type === 'response.output_item.done') {
      const upstreamIndex = event.output_index;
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
          merge.accumulatedOutput.set(downstreamIndex, doneItem);
          merge.bufferedBytes += estimateJsonValueBytes(doneItem, maxBufferBytes - merge.bufferedBytes + 1);
          interceptedByUpstreamIndex.delete(upstreamIndex);
          if (merge.bufferedBytes > maxBufferBytes) {
            terminalStatus = { kind: 'err', error: bufferOverflowError() };
            break;
          }
          continue;
        }

        const call: InterceptedFunctionCall = {
          functionCall: event.item,
          parsedArguments: parseServerToolArguments(event.item.arguments),
        };
        const slots = finalDispatcher({ intercepted: call, loopState, liveInput });
        sawServerToolCall = true;
        interceptedByUpstreamIndex.delete(upstreamIndex);
        if (loopState.remainingToolCalls !== undefined) loopState.remainingToolCalls -= 1;
        for (const [slotIndex, slot] of slots.entries()) {
          const carrierIndex = slotIndex === 0 ? intercepted.reservedOutputIndex : merge.outputIndex++;
          const outputIndex = merge.outputIndex++;
          const carrierId = createRandomOpenAIResponsesItemId('reasoning');
          dispatchedSlots.push({ intercepted: call, slot, outputIndex, carrierIndex, carrierId });
          yield stamp({
            type: 'response.output_item.added',
            output_index: carrierIndex,
            item: { type: 'reasoning', id: carrierId, summary: [] },
          });
          for (const startEvent of serverToolStartEvents(merge, outputIndex, slot)) {
            yield { ok: true, value: startEvent };
          }
        }
        continue;
      }

      const downstreamIndex = openItems.get(upstreamIndex);
      if (downstreamIndex === undefined) continue;
      const itemId = openItemIds.get(upstreamIndex);
      const upstreamDoneItemId = (event.item as { id?: unknown }).id;
      const doneItem: OpenAIResponsesOutputItemEx = itemId !== undefined && upstreamDoneItemId !== itemId
        ? { ...event.item, id: itemId } as OpenAIResponsesOutputItemEx
        : event.item;
      yield stamp({ type: 'response.output_item.done', output_index: downstreamIndex, item: doneItem });
      merge.accumulatedOutput.set(downstreamIndex, doneItem);
      merge.bufferedBytes += estimateJsonValueBytes(doneItem, maxBufferBytes - merge.bufferedBytes + 1);
      if (merge.bufferedBytes > maxBufferBytes) {
        terminalStatus = { kind: 'err', error: bufferOverflowError() };
        break;
      }
      continue;
    }

    const maybeIndexed = event as OpenAIResponsesStreamEventEx & { output_index?: unknown };
    const pending = typeof maybeIndexed.output_index === 'number'
      ? interceptedByUpstreamIndex.get(maybeIndexed.output_index)
      : undefined;
    if (pending !== undefined) {
      interceptedBytes += estimateJsonValueBytes(event, maxBufferBytes - interceptedBytes + 1);
      if (interceptedBytes > maxBufferBytes) {
        terminalStatus = { kind: 'err', error: bufferOverflowError() };
        break;
      }
      pending.bufferedEvents.push(event);
      continue;
    }

    if ((event.type as string) === 'ping' || (event.type as string) === 'keepalive') continue;

    const rewritten = rewriteOutputIndex(event, openItems, openItemIds, merge);
    if (rewritten !== null) {
      const maybeItemEvent = rewritten as OpenAIResponsesStreamEventEx & { output_index?: number; item?: unknown };
      if (
        maybeItemEvent.item !== undefined
        && typeof maybeItemEvent.output_index === 'number'
        && (rewritten.type.endsWith('.added') || rewritten.type.endsWith('.done'))
      ) {
        merge.accumulatedOutput.set(
          maybeItemEvent.output_index,
          maybeItemEvent.item as OpenAIResponsesOutputItemEx,
        );
        merge.bufferedBytes += estimateJsonValueBytes(maybeItemEvent.item, maxBufferBytes - merge.bufferedBytes + 1);
        if (merge.bufferedBytes > maxBufferBytes) {
          terminalStatus = { kind: 'err', error: bufferOverflowError() };
          break;
        }
      }
      yield stamp(rewritten);
      continue;
    }

    yield stamp(event);
  }

  if (terminalStatus === undefined) {
    if (errorEvent !== undefined) {
      terminalStatus = { kind: 'error', event: errorEvent };
    } else {
      terminalStatus = {
        kind: 'err',
        error: {
          kind: 'protocol',
          cause: new Error('Upstream stream ended without a terminal event.'),
        },
      };
    }
  } else if (
    interceptedByUpstreamIndex.size > 0
    && (terminalStatus.kind === 'completed' || terminalStatus.kind === 'incomplete')
  ) {
    const unmatched = [...interceptedByUpstreamIndex.keys()];
    terminalStatus = {
      kind: 'err',
      error: {
        kind: 'protocol',
        cause: new Error(`Upstream emitted response.${terminalStatus.kind} without closing shim call items at upstream output_index ${unmatched.join(', ')}.`),
      },
    };
  }

  return { dispatchedSlots, sawServerToolCall, sawClientToolCall, turnUsage, terminalStatus };
};

export interface CreateOpenAIResponsesHostedToolsStageOptions {
  readonly subRequests: GatewaySubRequestEntries;
}

export const createOpenAIResponsesHostedToolsStage = (
  options: CreateOpenAIResponsesHostedToolsStageOptions,
) => {
  const registrations: readonly ServerToolRegistration[] = [webSearchServerTool, imageGenerationServerTool];
  const maxBufferBytes = DEFAULT_MAX_COLLECTED_RESPONSE_BYTES;

  return chatOperationFacts('openaiResponses').defineStage({
    name: 'openai-responses:hosted-tools',
    through: {
      request: {
        needs: {
          candidate: required<ModelCandidate>(),
          payload: required<CanonicalOpenAIResponsesPayload>(),
          targetApi: required<ChatTargetApi>(),
        },
        provides: {
          payload: required<CanonicalOpenAIResponsesPayload>(),
        },
      },
      response: {
        needs: {
          http: required<HttpResponseFact | null>(),
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          selectedCandidate: optional<SelectedCandidate>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
        provides: {
          outcome: required<UpstreamOutcome<'openaiResponses'>>(),
          usage: optional<Deferred<readonly UsageEntry[]>>(),
        },
      },
    },
    return: {
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiResponses'>>(),
      },
    },
    execute: async (facts, scope) => {
      const preparedTools: Array<Extract<ServerToolPrepareResult, { type: 'active' }>> = [];
      for (const prepareServerTool of registrations) {
        const prepared = await prepareServerTool({
          payload: facts.payload,
          candidate: facts.candidate,
          targetApi: facts.targetApi,
          scope,
          subRequests: options.subRequests,
        });
        if (prepared.type === 'inactive') continue;
        if (prepared.type === 'invalid-request') {
          return {
            http: null,
            outcome: {
              kind: 'error',
              error: {
                source: 'local',
                status: 400,
                body: {
                  error: {
                    message: prepared.message,
                    type: prepared.errorType ?? 'invalid_request_error',
                    param: prepared.param,
                    code: prepared.code === undefined ? 'invalid_request_error' : prepared.code,
                  },
                },
              },
            },
          };
        }
        preparedTools.push(prepared);
      }

      if (preparedTools.length === 0) {
        return await scope.next(facts);
      }

      let workingPayload = facts.payload;
      const active: ActiveServerTool[] = [];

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
        let helperFunctionChoice: {
          readonly original: Exclude<OpenAIResponsesToolChoice, string>;
          readonly rewritten: Exclude<OpenAIResponsesToolChoice, string>;
        } | undefined;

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
              ) return selector;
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
          canonicalHostedTool = rewrite.canonicalTopLevelHostedTool;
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
      const replayCodec = scope.services.sidecarCodec.codecFor(SidecarDomain.OpenAIResponsesHostedToolCall);
      const expandedInput = await expandServerToolHistory(canonicalInput, active, replayCodec);
      const turn1Payload: CanonicalOpenAIResponsesPayload = { ...workingPayload, input: expandedInput };

      const hostedActive = active.filter(
        (entry): entry is ActiveServerTool & { readonly hosted: ServerToolHostedDispatch } =>
          entry.hosted !== undefined,
      );
      if (hostedActive.length === 0) {
        return await scope.next({ ...facts, payload: turn1Payload });
      }

      const dispatchers = new Map<string, ServerToolDispatcher>();
      for (const entry of hostedActive) dispatchers.set(entry.toolName, entry.hosted.dispatcher);

      const maxToolCallsNum = finiteJsonNumberValue(turn1Payload.max_tool_calls);
      const loopState: ServerToolLoopState = {
        iterationCount: 1,
        remainingToolCalls: maxToolCallsNum,
      };
      const demoteForcedServerToolChoiceAfterFirstTurn = isForcedServerToolChoice(turn1Payload.tool_choice, dispatchers);

      const firstBack = await scope.next({ ...facts, payload: turn1Payload });
      if (firstBack.outcome.kind !== 'stream') return firstBack;

      const extraUsageEntries: UsageEntry[] = [];
      let resolveTurnsDone!: () => void;
      const turnsDone = new Promise<void>(resolve => {
        resolveTurnsDone = resolve;
      });

      const stream = scope.wrapStream<
        OpenAIResponsesStreamEventEx,
        ProtocolStreamError<HttpStreamError>,
        OpenAIResponsesStreamEventEx,
        ProtocolStreamError<HttpStreamError>
      >(firstBack.outcome.stream, async function* (inner, producer) {
        const merge = createMergeState();
        let currentPayload = turn1Payload;
        let currentLiveInput: readonly CanonicalOpenAIResponsesInputItem[] = canonicalInput;

        const materializeSlots = async function* (
          dispatchedSlots: readonly DispatchedServerToolSlot[],
        ): AsyncGenerator<Result<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>>, boolean> {
          for (const { intercepted, slot, outputIndex, carrierIndex, carrierId } of dispatchedSlots) {
            if (producer.signal.aborted) return false;
            const lifecycle = slot.run(producer);
            let slotResult: ServerToolSlotResult | undefined;
            try {
              let step = await lifecycle.next();
              while (!step.done) {
                if (producer.signal.aborted) return false;
                yield { ok: true, value: stampServerToolEvent(merge, outputIndex, slot.id, step.value) };
                step = await lifecycle.next();
              }
              slotResult = step.value;
            } finally {
              if (slotResult === undefined) {
                await lifecycle.return(undefined as never);
              }
            }
            const replayItem: OpenAIResponsesOutputItemEx = {
              type: 'reasoning',
              id: carrierId,
              summary: [],
              encrypted_content: await replayCodec.encode({
                v: SERVER_TOOL_REPLAY_VERSION,
                type: slotResult.item.type,
                functionCall: intercepted.functionCall,
                ...(slotResult.replayData === undefined ? {} : { data: slotResult.replayData }),
              }),
            };
            merge.accumulatedOutput.set(carrierIndex, replayItem);
            merge.bufferedBytes += estimateJsonValueBytes(replayItem, maxBufferBytes - merge.bufferedBytes + 1);
            yield {
              ok: true,
              value: {
                type: 'response.output_item.done',
                output_index: carrierIndex,
                item: replayItem,
                sequence_number: merge.sequenceNumber++,
              } as OpenAIResponsesStreamEventEx,
            };
            for (const endEvent of serverToolEndEvents(merge, outputIndex, slot, slotResult, maxBufferBytes)) {
              yield { ok: true, value: endEvent };
            }
            if (merge.bufferedBytes > maxBufferBytes) {
              yield { ok: false, error: bufferOverflowError() };
              return false;
            }
          }
          return true;
        };

        const rewriteTurnProtocolError = (
          err: ProtocolStreamError<HttpStreamError>,
        ): ProtocolStreamError<HttpStreamError> => {
          if (
            err.kind === 'protocol'
            && err.event !== undefined
            && merge.lastSeenModel !== null
            && merge.upstreamResponseSnapshot !== undefined
          ) {
            const rawNotification = err.event.notification;
            const notification = isJsonObject(rawNotification) && rawNotification.type === 'error'
              ? { ...rawNotification, sequence_number: merge.sequenceNumber++ }
              : undefined;
            const rawFailed = err.event.failed;
            const matchedFailed = isJsonObject(rawFailed)
              && rawFailed.type === 'response.failed'
              && isJsonObject(rawFailed.response)
              ? rawFailed
              : undefined;
            if (notification !== undefined || matchedFailed !== undefined) {
              const failedResponse = matchedFailed !== undefined && isJsonObject(matchedFailed.response)
                ? matchedFailed.response
                : undefined;
              const failedError = failedResponse !== undefined && isJsonObject(failedResponse.error)
                ? (failedResponse.error as unknown as OpenAIResponsesErrorEx)
                : notification !== undefined
                  ? responseErrorFromNotification(notification)
                  : { code: 'server_error', message: 'Upstream OpenAI Responses SSE error' };
              const failed = matchedFailed !== undefined
                ? (synthesizeTerminalEvent(merge, { kind: 'failed', error: failedError }, active) as unknown as JsonObject)
                : undefined;
              return {
                kind: 'protocol',
                cause: err.cause,
                event: {
                  ...(notification !== undefined ? { notification } : {}),
                  ...(failed !== undefined ? { failed } : {}),
                },
              };
            }
          }
          return err;
        };

        const firstCursor = producer.read(inner);
        let firstCursorOpen = true;
        const discardFirstCursor = (): void => {
          if (!firstCursorOpen) return;
          firstCursorOpen = false;
          firstCursor.discard();
        };
        try {
          let currentTurn = yield* consumeTurnStreaming(
            firstCursor,
            merge,
            true,
            dispatchers,
            loopState,
            active,
            currentLiveInput,
            maxBufferBytes,
          );
          merge.accumulatedUsage = sumUsage(merge.accumulatedUsage, currentTurn.turnUsage);

          for (;;) {
            if (producer.signal.aborted) return;

            if (currentTurn.terminalStatus.kind === 'err') {
              const err = currentTurn.terminalStatus.error;
              if (currentTurn.sawServerToolCall && !producer.signal.aborted) {
                discardFirstCursor();
                const ok = yield* materializeSlots(currentTurn.dispatchedSlots);
                if (!ok) return;
              }
              yield { ok: false, error: rewriteTurnProtocolError(err) };
              discardFirstCursor();
              return;
            }

            if (currentTurn.terminalStatus.kind === 'failed') {
              if (currentTurn.sawServerToolCall && !producer.signal.aborted) {
                discardFirstCursor();
                const ok = yield* materializeSlots(currentTurn.dispatchedSlots);
                if (!ok) return;
              }
              const failedEvent: OpenAIResponsesStreamEventEx = merge.lastSeenModel !== null
                && merge.upstreamResponseSnapshot !== undefined
                ? synthesizeTerminalEvent(
                    merge,
                    { kind: 'failed', error: currentTurn.terminalStatus.response.error },
                    active,
                  )
                : {
                    type: 'response.failed',
                    sequence_number: merge.sequenceNumber++,
                    response: currentTurn.terminalStatus.response,
                  };
              yield { ok: true, value: failedEvent };
              return;
            }

            if (currentTurn.terminalStatus.kind === 'error') {
              if (currentTurn.sawServerToolCall && !producer.signal.aborted) {
                discardFirstCursor();
                const ok = yield* materializeSlots(currentTurn.dispatchedSlots);
                if (!ok) return;
              }
              return;
            }

            if (currentTurn.terminalStatus.kind === 'incomplete') {
              if (currentTurn.sawServerToolCall) {
                discardFirstCursor();
                const ok = yield* materializeSlots(currentTurn.dispatchedSlots);
                if (!ok) return;
              }
              yield {
                ok: true,
                value: synthesizeTerminalEvent(
                  merge,
                  { kind: 'incomplete', incompleteDetails: currentTurn.terminalStatus.response.incomplete_details },
                  active,
                ),
              };
              return;
            }

            if (!currentTurn.sawServerToolCall && !currentTurn.sawClientToolCall) {
              yield {
                ok: true,
                value: synthesizeTerminalEvent(merge, { kind: 'completed' }, active),
              };
              return;
            }

            discardFirstCursor();
            const materialized = yield* materializeSlots(currentTurn.dispatchedSlots);
            if (!materialized) return;

            if (currentTurn.sawClientToolCall) {
              yield {
                ok: true,
                value: synthesizeTerminalEvent(merge, { kind: 'completed' }, active),
              };
              return;
            }

            if (producer.signal.aborted) return;

            const nextCanonicalInput: CanonicalOpenAIResponsesInputItem[] = [
              ...canonicalInput,
              ...materializeAccumulatedOutput(merge).map(item => item as CanonicalOpenAIResponsesInputItem),
            ];
            currentLiveInput = nextCanonicalInput;

            let nextPayload: CanonicalOpenAIResponsesPayload = {
              ...currentPayload,
              input: await expandServerToolHistory(nextCanonicalInput, active, replayCodec),
            };
            if (loopState.remainingToolCalls !== undefined) {
              nextPayload = { ...nextPayload, max_tool_calls: Math.max(0, loopState.remainingToolCalls) };
            } else if ('max_tool_calls' in nextPayload) {
              const { max_tool_calls: _omitted, ...withoutMaxToolCalls } = nextPayload;
              nextPayload = withoutMaxToolCalls;
            }

            if (demoteForcedServerToolChoiceAfterFirstTurn) {
              const choice = nextPayload.tool_choice;
              nextPayload = {
                ...nextPayload,
                tool_choice: typeof choice === 'object' && choice?.type === 'allowed_tools'
                  ? { ...choice, mode: 'auto' }
                  : 'auto',
              };
            }

            currentPayload = nextPayload;
            loopState.iterationCount += 1;

            if (producer.signal.aborted) return;

            const nextCall = producer.next({ ...facts, payload: currentPayload });
            let nextAnswer: Awaited<typeof nextCall>;
            try {
              nextAnswer = await nextCall;
            } catch (panic) {
              producer.abort(nextCall, panic).discard();
              throw panic;
            }

            let nextCursor: StreamCursor<OpenAIResponsesStreamEventEx, ProtocolStreamError<HttpStreamError>> | undefined;
            let disposed = false;
            let panicked = false;
            let usageCollected = false;

            const disposeNext = (reason?: unknown): void => {
              if (disposed) return;
              disposed = true;
              producer.abort(nextCall, reason).discard();
            };

            const collectNextUsage = async (): Promise<void> => {
              if (usageCollected) return;
              usageCollected = true;
              if (nextAnswer.usage !== undefined) {
                extraUsageEntries.push(...(await producer.read(nextAnswer.usage)));
              }
            };

            try {
              if (nextAnswer.outcome.kind === 'error') {
                const status = nextAnswer.outcome.error.status ?? nextAnswer.http?.status ?? 502;
                const notification: JsonObject = {
                  ...notificationFromProtocolError(nextAnswer.outcome.error, status),
                  sequence_number: merge.sequenceNumber++,
                };
                const failed = synthesizeTerminalEvent(
                  merge,
                  { kind: 'failed', error: responseErrorFromNotification(notification) },
                  active,
                ) as unknown as JsonObject;
                await collectNextUsage();
                disposeNext();
                yield {
                  ok: false,
                  error: {
                    kind: 'protocol',
                    cause: new Error(responseErrorFromNotification(notification).message),
                    event: { notification, failed },
                  },
                };
                return;
              }

              if (nextAnswer.outcome.kind !== 'stream') {
                disposeNext();
                throw new Error('Hosted-tool continuation returned a non-stream outcome');
              }

              nextCursor = producer.read(nextAnswer.outcome.stream);
              currentTurn = yield* consumeTurnStreaming(
                nextCursor,
                merge,
                false,
                dispatchers,
                loopState,
                active,
                currentLiveInput,
                maxBufferBytes,
              );
              merge.accumulatedUsage = sumUsage(merge.accumulatedUsage, currentTurn.turnUsage);
              if (currentTurn.terminalStatus.kind === 'err') {
                const err = currentTurn.terminalStatus.error;
                if (currentTurn.sawServerToolCall && !producer.signal.aborted) {
                  const ok = yield* materializeSlots(currentTurn.dispatchedSlots);
                  if (!ok) return;
                }
                // Discard the inner cursor and collect Round 2+ usage BEFORE
                // yielding `Err` so a consumer that immediately stops on `Err`
                // never bypasses billable Round 2 token accounting.
                nextCursor.discard();
                await collectNextUsage();
                disposeNext();
                yield { ok: false, error: rewriteTurnProtocolError(err) };
                return;
              }
              nextCursor.discard();
              await collectNextUsage();
              disposeNext();
            } catch (panic) {
              panicked = true;
              nextCursor?.discard();
              disposeNext(panic);
              throw panic;
            } finally {
              nextCursor?.discard();
              if (!panicked) {
                try {
                  await collectNextUsage();
                } finally {
                  disposeNext();
                }
              } else {
                disposeNext();
              }
            }
          }
        } finally {
          discardFirstCursor();
          resolveTurnsDone();
        }
      });

      const usage = firstBack.usage !== undefined
        ? scope.wrapDeferred(firstBack.usage, async (innerUsage, producer) => {
            const firstEntries = await producer.read(innerUsage);
            await turnsDone;
            return combineUsageEntries([...firstEntries, ...extraUsageEntries]);
          })
        : scope.createDeferred<readonly UsageEntry[]>(async () => {
            await turnsDone;
            return combineUsageEntries(extraUsageEntries);
          });

      return {
        ...firstBack,
        outcome: { kind: 'stream', stream },
        usage,
      };
    },
  });
};
