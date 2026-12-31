import { jsonrepair } from 'jsonrepair';

import { internalDebugErrorFields, toInternalDebugError } from '../../../../../shared/internal-error.ts';
import { abortedFailure, bufferedBodyText, isAbortedOperationStreamError, operationStreamErrorToError, type GatewayServices } from '../../../../common/index.ts';
import { getCompiledSubRequest, type SubRequestPipelineKey } from '../../../../compiled.ts';
import { hostedTurns, sidecarCodecFactoryFor, SidecarDomain, type ChatTargetApi } from '../../../common/index.ts';
import { openaiResponsesInputError, openaiResponsesStreamErrorMessage } from '../../lib/errors.ts';
import { openaiResponsesTargetPicker } from '../../lib/shape.ts';
import { sumOpenAIResponsesUsage, type OpenAIResponsesUsage } from '../../lib/usage.ts';
import { imageGenerationHostedTool } from './image-generation.ts';
import { webSearchHostedTool } from './web-search.ts';
import { isJsonObject, parseJSONWithRawNumbers, readSafeJsonInteger, requireNonNegativeSafeJsonInteger, unspillAllLazyText, type TextValue } from '@floway-dev/json-shared';
import { createStream, defineStep, err, ok, required, service, type CompiledPipeline, type Err, type Result, type Scope, type StageScope } from '@floway-dev/pipeline';
import {
  createRandomOpenAIResponsesItemId, imageGenerationCallLifecycleEvents, isOpenAIResponsesAssistantInputItem,
  WEB_SEARCH_HOSTED_TYPE_NAMES, webSearchCallLifecycleEvents,
  type CanonicalOpenAIResponsesInputItem, type CanonicalOpenAIResponsesPayload, type OpenAIResponsesErrorBodyEx,
  type OpenAIResponsesErrorEx, type OpenAIResponsesErrorPayload, type OpenAIResponsesFunctionCallOutputItem,
  type OpenAIResponsesFunctionTool, type OpenAIResponsesHostedTool, type OpenAIResponsesOutputCustomToolCall,
  type OpenAIResponsesOutputFunctionCallEx, type OpenAIResponsesOutputImageGenerationCall, type OpenAIResponsesOutputItemEx,
  type OpenAIResponsesOutputWebSearchCall, type OpenAIResponsesResultEx, type OpenAIResponsesStreamEventEx,
  type OpenAIResponsesTool, type OpenAIResponsesToolChoice,
} from '@floway-dev/protocols/openai-responses';
import type { SidecarCodec } from '@floway-dev/translate';
import { formatBufferedBodySnippet, operationOk, type OpenAIResponsesAction, type OperationError, type OperationStreamError, type ProtocolOperationResult, type UpstreamModel } from '@floway-dev/upstream';

type SubRequestPipeline<K extends SubRequestPipelineKey> = ReturnType<typeof getCompiledSubRequest<K>>;
type SubRequestInput<K extends SubRequestPipelineKey> =
  SubRequestPipeline<K> extends CompiledPipeline<infer Req, unknown, GatewayServices> ? Omit<Req, 'inbound.http.headers'> : never;
type SubRequestOutput<K extends SubRequestPipelineKey> =
  SubRequestPipeline<K> extends CompiledPipeline<any, infer Res, GatewayServices> ? Res : never;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type UnstampedErrorEvent = DistributiveOmit<Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>, 'sequence_number'>;
type NonStringToolChoice = Exclude<OpenAIResponsesToolChoice, string>;
type AllowedToolSelector = Extract<NonStringToolChoice, { type: 'allowed_tools' }>['tools'][number];
type StreamFrame = Result<OpenAIResponsesStreamEventEx, OperationStreamError>;

export interface HostedToolProducerContext {
  readonly producer: StageScope<GatewayServices>;
  readonly openSubRequest: <K extends SubRequestPipelineKey>(
    key: K,
    req: SubRequestInput<K>,
  ) => Promise<{ readonly response: SubRequestOutput<K>; readonly release: () => void }>;
}

export type HostedToolCallItem = OpenAIResponsesOutputWebSearchCall | OpenAIResponsesOutputImageGenerationCall;
export type HostedToolProgressEvent = Omit<
  Extract<OpenAIResponsesStreamEventEx, { type: 'response.image_generation_call.partial_image' }>,
  'output_index' | 'item_id' | 'sequence_number'
>;
export type HostedToolSlotReturn =
  | { readonly item: HostedToolCallItem; readonly replayData?: unknown }
  | { readonly aborted: true; readonly reason?: unknown };

export type HostedToolHistoryExpansion = (
  | { readonly callSource: 'replay' }
  | { readonly callSource: 'synthesized'; readonly synthesizedCall: { readonly callId: string; readonly arguments: string } }
) & {
  readonly output: OpenAIResponsesFunctionCallOutputItem<TextValue>['output'];
  readonly feedback?: Array<Extract<CanonicalOpenAIResponsesInputItem<TextValue>, { type: 'message' }> & { role: 'user' }>;
};

export interface HostedToolResultSlot {
  readonly id: string;
  readonly itemType: 'web_search_call' | 'image_generation_call';
  readonly run: () => AsyncGenerator<HostedToolProgressEvent, HostedToolSlotReturn>;
}

export interface HostedToolLoopState { iterationCount: number; remainingToolCalls: number | undefined }

export type HostedToolDispatcher = (args: {
  readonly intercepted: { readonly functionCall: OpenAIResponsesOutputFunctionCallEx; readonly parsedArguments: Record<string, unknown> | null };
  readonly loopState: HostedToolLoopState;
  readonly currentInput: readonly CanonicalOpenAIResponsesInputItem<TextValue>[];
  readonly producerCtx: HostedToolProducerContext;
}) => HostedToolResultSlot;

interface HostedToolDispatchSpec {
  readonly hostedTypes: readonly string[];
  recognizeHostedTool(raw: OpenAIResponsesTool<TextValue>): OpenAIResponsesHostedTool<TextValue> | undefined;
  buildFunctionTool(canonical: OpenAIResponsesHostedTool<TextValue>, toolName: string): OpenAIResponsesFunctionTool;
  readonly dispatcher: HostedToolDispatcher;
}

export type HostedToolPrepareResult =
  | { readonly type: 'inactive' }
  | { readonly type: 'invalid-request'; readonly message: string; readonly param: string | null; readonly errorType?: string; readonly code?: string | null }
  | {
    readonly type: 'active';
    readonly baseToolName: string;
    readonly payload?: CanonicalOpenAIResponsesPayload<TextValue>;
    readonly expandHistoryItem?: (item: CanonicalOpenAIResponsesInputItem<TextValue>, replay?: { readonly data: unknown }) => HostedToolHistoryExpansion | undefined;
    readonly hosted?: HostedToolDispatchSpec;
  };

export type HostedToolRegistration = (context: {
  readonly payload: CanonicalOpenAIResponsesPayload<TextValue>;
  readonly model: UpstreamModel;
  readonly scope: Pick<Scope, 'signal'> & { readonly services: GatewayServices };
  readonly targetApi: ChatTargetApi;
}) => HostedToolPrepareResult | Promise<HostedToolPrepareResult>;

type ActiveHostedTool = Extract<HostedToolPrepareResult, { readonly type: 'active' }> & {
  readonly toolName: string;
  readonly canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
};

type SynthesizedTerminal =
  | { readonly kind: 'completed' }
  | { readonly kind: 'failed'; readonly error: OpenAIResponsesResultEx['error'] }
  | { readonly kind: 'incomplete'; readonly incompleteDetails: OpenAIResponsesResultEx['incomplete_details'] };

interface HostedToolCallPayload {
  readonly v: 1;
  readonly type: string;
  readonly functionCall: OpenAIResponsesOutputFunctionCallEx;
  readonly data?: unknown;
}

const SERVER_TOOL_REPLAY_VERSION = 1;
const HOSTED_TOOL_REGISTRATIONS: readonly HostedToolRegistration[] = [webSearchHostedTool, imageGenerationHostedTool];

const isUnqualifiedSelector = (selector: unknown): selector is Record<string, unknown> & { type: string } =>
  isJsonObject(selector) && typeof selector.type === 'string' && selector.namespace === undefined;

const choiceSelectors = (choice: OpenAIResponsesToolChoice | null | undefined): readonly unknown[] =>
  (typeof choice !== 'object' || choice === null ? [] : choice.type === 'allowed_tools' ? (Array.isArray(choice.tools) ? choice.tools : []) : [choice]);

const mapToolChoiceSelectors = (choice: NonStringToolChoice, transform: (selector: unknown, inAllowedTools: boolean) => unknown): NonStringToolChoice => {
  if (choice.type === 'allowed_tools' && Array.isArray(choice.tools)) {
    const tools = choice.tools.map(selector => transform(selector, true) as AllowedToolSelector);
    return tools.some((tool, index) => tool !== choice.tools[index]) ? { ...choice, tools } : choice;
  }
  return transform(choice, false) as NonStringToolChoice;
};

const mapPayloadToolLists = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  transform: (tools: OpenAIResponsesTool<TextValue>[], isTopLevel: boolean) => OpenAIResponsesTool<TextValue>[],
): CanonicalOpenAIResponsesPayload<TextValue> => {
  const tools = Array.isArray(payload.tools) ? transform(payload.tools, true) : undefined;
  let inputChanged = false;
  const input = payload.input.map(item => {
    if (item.type !== 'additional_tools' && item.type !== 'tool_search_output') return item;
    const next = transform(item.tools, false);
    if (next === item.tools) return item;
    inputChanged = true;
    return { ...item, tools: next };
  });
  return tools === payload.tools && !inputChanged
    ? payload
    : { ...payload, ...(tools === undefined ? {} : { tools }), ...(inputChanged ? { input } : {}) };
};

// Native declarations and their output items share the hosted call budget.
// Client-side tool search and local shell commands run outside the provider.
// https://developers.openai.com/api/reference/python/resources/responses/methods/create
const isNativeHostedToolOrCall = (item: { type?: unknown; execution?: unknown; environment?: unknown }): boolean => {
  switch (item.type) {
  case 'file_search': case 'file_search_call': case 'web_search_call':
  case 'image_generation': case 'image_generation_call':
  case 'code_interpreter': case 'code_interpreter_call': case 'mcp': case 'mcp_call':
    return true;
  case 'tool_search': case 'tool_search_call': return item.execution !== 'client';
  case 'shell': case 'shell_call': return isJsonObject(item.environment) && item.environment.type !== 'local';
  default: return WEB_SEARCH_HOSTED_TYPE_NAMES.some(type => type === item.type);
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
const allowsHostedCall = (choice: OpenAIResponsesToolChoice | null | undefined, name: string): boolean =>
  (choice == null || typeof choice === 'string'
    ? choice !== 'none'
    : (choice.type === 'function' || choice.type === 'allowed_tools')
      && choiceSelectors(choice).some(s => isJsonObject(s) && s.type === 'function' && s.name === name));

// max_tool_calls counts built-in calls. Preserve the caller's client functions
// and allowed subset when the last slot is spent, including input declarations.
// https://developers.openai.com/api/reference/python/resources/responses/methods/create
const afterHostedBudget = (payload: CanonicalOpenAIResponsesPayload<TextValue>, dispatchers: ReadonlyMap<string, HostedToolDispatcher>): CanonicalOpenAIResponsesPayload<TextValue> => {
  const keep = (tool: { type?: unknown; name?: unknown; namespace?: unknown }): boolean =>
    (tool.type === 'function' ? tool.namespace !== undefined || typeof tool.name !== 'string' || !dispatchers.has(tool.name) : !isNativeHostedToolOrCall(tool));
  let hasClientTools = false;
  const stripped = mapPayloadToolLists(payload, tools => {
    const remaining = tools.filter(keep);
    if (remaining.length > 0) hasClientTools = true;
    return remaining.length === tools.length ? tools : remaining;
  });
  const { max_tool_calls: _max, tool_choice: choice, ...rest } = stripped;
  if (typeof choice === 'object' && choice?.type === 'allowed_tools') {
    const allowed = choice.tools.filter(keep);
    return { ...rest, tool_choice: allowed.length === 0 ? 'none' : { ...choice, mode: 'auto', tools: allowed } };
  }
  return { ...rest, tool_choice: hasClientTools ? 'auto' : 'none' };
};

const isForcedServerToolChoice = (choice: OpenAIResponsesToolChoice | null | undefined, dispatchers: ReadonlyMap<string, HostedToolDispatcher>): boolean => {
  if (choice === 'required') return true;
  if (typeof choice !== 'object' || choice === null) return false;
  if (choice.type === 'function') return dispatchers.has(choice.name);
  return choice.type === 'allowed_tools' && choice.mode === 'required' && choiceSelectors(choice).some(s =>
    isUnqualifiedSelector(s) && s.type === 'function' && typeof s.name === 'string' && dispatchers.has(s.name));
};

const allocateServerToolName = (
  baseName: string,
  tools: readonly OpenAIResponsesTool<TextValue>[],
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
  choice?: OpenAIResponsesToolChoice | null,
): { readonly toolName: string; readonly clientOwnsBaseName: boolean } => {
  const taken = new Set<string>();
  const unqualifiedClientNames = new Set<string>();
  const reserveTools = (inventory: readonly OpenAIResponsesTool<TextValue>[]): void => {
    for (const tool of inventory) {
      if (tool.type === 'function' || tool.type === 'custom') {
        taken.add(tool.name);
        if (!('namespace' in tool) || tool.namespace === undefined) unqualifiedClientNames.add(tool.name);
      } else if (tool.type === 'namespace' && Array.isArray(tool.tools)) {
        for (const child of tool.tools) {
          if (isJsonObject(child) && (child.type === 'function' || child.type === 'custom') && typeof child.name === 'string') taken.add(child.name);
        }
      }
    }
  };
  reserveTools(tools);
  for (const item of input) {
    if (item.type === 'function_call' || item.type === 'custom_tool_call') {
      taken.add(item.name);
      if (item.namespace === undefined) unqualifiedClientNames.add(item.name);
    } else if ((item.type === 'tool_search_output' || item.type === 'additional_tools') && Array.isArray(item.tools)) {
      reserveTools(item.tools);
    }
  }
  for (const selector of choiceSelectors(choice)) {
    if (isJsonObject(selector) && (selector.type === 'function' || selector.type === 'custom') && typeof selector.name === 'string'
      && !(selector.type === 'function' && selector.name === baseName && selector.namespace === undefined)) taken.add(selector.name);
  }
  const clientOwnsBaseName = unqualifiedClientNames.has(baseName);
  if (!taken.has(baseName)) return { toolName: baseName, clientOwnsBaseName };
  for (let i = 2; i <= 1000; i += 1) {
    const candidate = `${baseName}_${i}`;
    if (!taken.has(candidate)) return { toolName: candidate, clientOwnsBaseName };
  }
  throw new Error(`Unable to resolve a free server tool function name for ${baseName} within 1000 attempts`);
};

const rewriteHostedDeclarations = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  hosted: HostedToolDispatchSpec,
  toolName: string,
): { readonly payload: CanonicalOpenAIResponsesPayload<TextValue>; readonly canonicalTopLevelHostedTool: OpenAIResponsesHostedTool<TextValue> | undefined } => {
  let matchedAny = false;
  let canonicalTopLevelHostedTool: OpenAIResponsesHostedTool<TextValue> | undefined;
  const nextPayload = mapPayloadToolLists(payload, (tools, isTopLevel) => {
    const rewritten: OpenAIResponsesTool<TextValue>[] = [];
    let canonical: OpenAIResponsesHostedTool<TextValue> | undefined;
    let replacementIndex = -1;
    for (const raw of tools) {
      const recognized = hosted.recognizeHostedTool(raw);
      if (recognized === undefined) {
        rewritten.push(raw);
        continue;
      }
      if (replacementIndex === -1) {
        replacementIndex = rewritten.length;
        rewritten.push(raw);
      }
      canonical = recognized;
    }
    if (canonical === undefined) return tools;
    matchedAny = true;
    if (isTopLevel) canonicalTopLevelHostedTool = canonical;
    rewritten[replacementIndex] = hosted.buildFunctionTool(canonical, toolName);
    return rewritten;
  });
  if (!matchedAny) throw new Error('Hosted server-tool registration did not match any request tool');
  return { payload: nextPayload, canonicalTopLevelHostedTool };
};

const parseServerToolArguments = (argumentsJson: string): Record<string, unknown> | null => {
  if (argumentsJson === '') return {};
  try {
    const parsed = parseJSONWithRawNumbers(jsonrepair(argumentsJson));
    return isJsonObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const isHostedToolCallPayload = (value: unknown): value is HostedToolCallPayload =>
  isJsonObject(value) && value.v === SERVER_TOOL_REPLAY_VERSION && typeof value.type === 'string'
  && isJsonObject(value.functionCall) && value.functionCall.type === 'function_call'
  && typeof value.functionCall.call_id === 'string' && typeof value.functionCall.name === 'string'
  && typeof value.functionCall.arguments === 'string' && typeof value.functionCall.status === 'string';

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

    const replays: HostedToolCallPayload[] = [];
    const content: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
    for (const [item, value] of await Promise.all(turn.map(async item => [
      item,
      item.type === 'reasoning' && typeof item.encrypted_content === 'string' ? await codec.decode(item.encrypted_content) : undefined,
    ] as const))) {
      if (value === undefined) content.push(item);
      else if (!isHostedToolCallPayload(value)) throw new TypeError('Invalid hosted-tool replay data');
      else replays.push(value);
    }

    const feedback: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
    let carrierIndex = 0;
    for (const item of content) {
      const candidate = replays[carrierIndex];
      const replay = candidate?.type === item.type ? candidate : undefined;
      if (replay !== undefined) carrierIndex += 1;
      let handled = false;
      for (const entry of active) {
        const expansion = entry.expandHistoryItem?.(item, replay === undefined ? undefined : { data: replay.data });
        if (expansion === undefined) continue;
        if (expansion.callSource === 'replay' && replay === undefined) throw new TypeError('Hosted-tool history expansion matched an absent replay');
        const functionCall: OpenAIResponsesOutputFunctionCallEx = expansion.callSource === 'replay'
          ? replay!.functionCall
          : { type: 'function_call', call_id: expansion.synthesizedCall.callId, name: entry.toolName, arguments: expansion.synthesizedCall.arguments, status: 'completed' };
        result.push(functionCall);
        feedback.push({ type: 'function_call_output', call_id: functionCall.call_id, output: expansion.output }, ...(expansion.feedback ?? []));
        handled = true;
        break;
      }
      if (handled) continue;
      if (item.type !== 'function_call' && item.type !== 'custom_tool_call') {
        result.push(...feedback);
        feedback.length = 0;
      }
      result.push(item);
    }
    result.push(...feedback);
  }
  return result;
};

const errorEventFromOperationError = (error: Exclude<OperationError<OpenAIResponsesErrorBodyEx>, { readonly kind: 'aborted' }>): UnstampedErrorEvent => {
  if (error.kind === 'transport') throw error.error;
  if (error.kind === 'protocol') return { ...error.error, type: 'error' };
  if (error.body.kind === 'json' && isJsonObject(error.body.value)) return { ...error.body.value, type: 'error' } as UnstampedErrorEvent;
  const message = error.body.kind === 'bytes' && error.body.bytes.byteLength > 0
    ? formatBufferedBodySnippet(error.body)
    : error.body.kind === 'json' ? JSON.stringify(error.body.value) : bufferedBodyText(error.body) || `Upstream returned HTTP ${error.head.status}`;
  return { type: 'error', code: 'server_error', message, param: null };
};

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
    readonly restoredToolChoice: NonStringToolChoice | undefined;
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
    const prepared = await prepareTool({ payload: workingPayload, model, scope, targetApi });
    if (prepared.type === 'inactive') continue;
    if (prepared.type === 'invalid-request') {
      const { message, param, code = 'invalid_request_error', errorType } = prepared;
      return { kind: 'error', error: openaiResponsesInputError({ message, param, code, ...(errorType !== undefined ? { errorType } : {}) }) };
    }
    if (prepared.payload !== undefined) workingPayload = prepared.payload;
    preparedTools.push(prepared);
  }

  if (preparedTools.length === 0) return { kind: 'inactive' };
  let restoredToolChoice: NonStringToolChoice | undefined;
  for (const prepared of preparedTools) {
    const currentTools = Array.isArray(workingPayload.tools) ? workingPayload.tools : [];
    const { toolName, clientOwnsBaseName } = allocateServerToolName(prepared.baseToolName, currentTools, workingPayload.input, workingPayload.tool_choice);
    const { hosted } = prepared;
    let canonicalHostedTool: OpenAIResponsesHostedTool | undefined;
    if (hosted !== undefined) {
      const rewrite = rewriteHostedDeclarations(workingPayload, hosted, toolName);
      canonicalHostedTool = await unspillAllLazyText(rewrite.canonicalTopLevelHostedTool, scope.services.fileStore);
      workingPayload = rewrite.payload;
    }

    const choice = workingPayload.tool_choice;
    if (hosted !== undefined && typeof choice === 'object' && choice !== null) {
      const rebased = toolName !== prepared.baseToolName && !clientOwnsBaseName
        ? mapToolChoiceSelectors(choice, selector =>
            (isUnqualifiedSelector(selector) && selector.type === 'function' && selector.name === prepared.baseToolName
              ? { ...selector, name: toolName }
              : selector))
        : choice;
      const selectsHosted = rebased !== choice || hosted.hostedTypes.includes(choice.type)
        || (choice.type === 'allowed_tools' && choiceSelectors(choice).some(s =>
          isUnqualifiedSelector(s) && (hosted.hostedTypes.includes(s.type) || (choice.mode === 'required' && s.type === 'function' && s.name === toolName))));
      if (selectsHosted) restoredToolChoice ??= choice;
      if (rebased !== choice) workingPayload = { ...workingPayload, tool_choice: rebased };
    }
    active.push({ ...prepared, toolName, canonicalHostedTool });
  }

  const finalChoice = workingPayload.tool_choice;
  if (typeof finalChoice === 'object' && finalChoice !== null) {
    const rewrittenChoice = mapToolChoiceSelectors(finalChoice, (selector, inAllowedTools) => {
      if (inAllowedTools && !isUnqualifiedSelector(selector)) return selector;
      const selectorType = isJsonObject(selector) ? selector.type : undefined;
      const entry = typeof selectorType === 'string' ? active.find(candidate => candidate.hosted?.hostedTypes.includes(selectorType)) : undefined;
      if (entry === undefined) return selector;
      return inAllowedTools && isJsonObject(selector) ? { ...selector, type: 'function', name: entry.toolName } : { type: 'function', name: entry.toolName };
    });
    if (rewrittenChoice !== finalChoice) workingPayload = { ...workingPayload, tool_choice: rewrittenChoice };
  }

  const canonicalInput = workingPayload.input;
  const replayCodec = sidecarCodecFactoryFor(scope.services.auth).codecFor(SidecarDomain.OpenAIResponsesHostedToolCall);
  const expandedInput = await expandServerToolHistory(canonicalInput, active, replayCodec);
  return { kind: 'active', active, restoredToolChoice, canonicalInput, replayCodec, payload: { ...workingPayload, input: expandedInput } };
};

export const runOpenAIResponsesHostedToolsStage = defineStep({
  name: 'gateway:openai-responses:run-hosted-tools',
  services: service<GatewayServices>(),
  request: {
    needs: { model: required<UpstreamModel>(), payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(), action: required<OpenAIResponsesAction>() },
    provides: { payload: required<CanonicalOpenAIResponsesPayload<TextValue>>() },
  },
  response: { needs: { response: required<ProtocolOperationResult<'openaiResponses'>>() }, provides: { response: required<ProtocolOperationResult<'openaiResponses'>>() } },
  shortCircuit: { response: required<ProtocolOperationResult<'openaiResponses'>>() },
  execute: async (req, scope) => {
    const prepared = await prepareOpenAIResponsesHostedToolsRequest(req.payload, req.model, scope, openaiResponsesTargetPicker.pick(req.model));
    if (prepared.kind === 'inactive') return await scope.next(req);
    if (prepared.kind === 'error') return { response: prepared.error };

    const { active, restoredToolChoice, canonicalInput, replayCodec } = prepared;
    const { payload: _original, ...requestBase } = req;
    let currentPayload: CanonicalOpenAIResponsesPayload<TextValue> = prepared.payload;

    const dispatchers = new Map(active.flatMap(entry => (entry.hosted === undefined ? [] : [[entry.toolName, entry.hosted.dispatcher] as const])));
    // Native compaction echoes recent history items; only request-side rewriting applies.
    if (req.action === 'compact' || dispatchers.size === 0) return await scope.next({ ...requestBase, payload: currentPayload });

    const firstRes = await scope.next({ ...requestBase, payload: currentPayload });
    if (!firstRes.response.ok) return firstRes;

    const { head: firstHead, body: firstStream } = firstRes.response.value;
    const demoteForcedChoice = isForcedServerToolChoice(currentPayload.tool_choice, dispatchers);
    const initialRemainingToolCalls = readSafeJsonInteger(currentPayload.max_tool_calls);

    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<StreamFrame> {
        const turns = hostedTurns(producer, firstStream);
        const activeCalls = new Set<Promise<unknown>>();
        const releaseCall = (call: Promise<unknown>): void => {
          if (activeCalls.delete(call)) producer.cancel(call);
        };

        const openSubRequest: HostedToolProducerContext['openSubRequest'] = async (key, subReq) => {
          const entry = getCompiledSubRequest(key, {
            dynamicUpstreamDispatch: producer.services.withUpstreamKind !== undefined,
          }) as CompiledPipeline<Record<string, unknown>, SubRequestOutput<typeof key>, GatewayServices>;
          const call = producer.run(entry, { 'inbound.http.headers': [], ...subReq }, producer.services.subRequestServices());
          activeCalls.add(call);
          try {
            return { response: await call, release: () => releaseCall(call) };
          } catch (error) {
            releaseCall(call);
            throw error;
          }
        };
        const producerCtx: HostedToolProducerContext = { producer, openSubRequest };

        const loopState: HostedToolLoopState = { iterationCount: 1, remainingToolCalls: initialRemainingToolCalls };
        const synthesizedResponseId = `resp_shim_${crypto.randomUUID().replace(/-/g, '')}`;
        const output: Array<OpenAIResponsesOutputItemEx | undefined> = [];
        let sequenceNumber = 0;
        let nextOutputIndex = 0;
        let accumulatedUsage: OpenAIResponsesUsage | undefined;
        let lastSeenModel: string | null = null;
        let upstreamSnapshot: OpenAIResponsesResultEx | undefined;
        let firstTurnTools: OpenAIResponsesResultEx['tools'];
        let firstTurnChoice: OpenAIResponsesToolChoice | null | undefined;
        let firstTurnMaxCalls: OpenAIResponsesResultEx['max_tool_calls'];

        const stamp = (event: OpenAIResponsesStreamEventEx): StreamFrame => ok({ ...event, sequence_number: sequenceNumber++ });
        // Fail-hard contract: never synthesize a fallback model when upstream omits it.
        const requireModel = (): string => {
          if (lastSeenModel === null) {
            throw new Error('Server-tool shim cannot synthesize an OpenAI Responses envelope because upstream `response.created` did not report a `model` field.');
          }
          return lastSeenModel;
        };
        const buildResponse = (
          status: OpenAIResponsesResultEx['status'],
          options: { readonly isTerminal: boolean; readonly error?: OpenAIResponsesResultEx['error']; readonly incompleteDetails?: OpenAIResponsesResultEx['incomplete_details'] },
        ): OpenAIResponsesResultEx => {
          const model = requireModel();
          if (upstreamSnapshot === undefined) {
            throw new Error(`Server-tool shim cannot synthesize an OpenAI Responses ${options.isTerminal ? 'terminal' : 'prologue'} envelope before upstream \`response.created\` is captured.`);
          }
          const restoredTools = (firstTurnTools ?? upstreamSnapshot.tools)?.map(tool =>
            (tool.type !== 'function' || ('namespace' in tool && tool.namespace !== undefined)
              ? tool
              : active.find(entry => entry.canonicalHostedTool !== undefined && entry.toolName === tool.name)?.canonicalHostedTool ?? tool));
          const choiceToEcho = restoredToolChoice ?? (options.isTerminal ? firstTurnChoice : upstreamSnapshot.tool_choice);
          const { tool_choice: _ignoredChoice, max_tool_calls: _ignoredMax, ...baseSnapshot } = upstreamSnapshot;
          return {
            ...(options.isTerminal ? baseSnapshot : upstreamSnapshot),
            id: synthesizedResponseId,
            object: 'response',
            model,
            status,
            output: options.isTerminal ? output.filter((item): item is OpenAIResponsesOutputItemEx => item !== undefined) : [],
            ...(!options.isTerminal ? { error: null, incomplete_details: null } : {}),
            ...(restoredTools !== undefined ? { tools: restoredTools } : {}),
            ...(choiceToEcho !== undefined ? { tool_choice: choiceToEcho } : {}),
            ...(options.isTerminal && firstTurnMaxCalls !== undefined ? { max_tool_calls: firstTurnMaxCalls } : {}),
            ...(options.isTerminal && accumulatedUsage !== undefined ? { usage: accumulatedUsage } : {}),
            ...(options.error !== undefined ? { error: options.error } : {}),
            ...(options.incompleteDetails !== undefined ? { incomplete_details: options.incompleteDetails } : {}),
          };
        };
        const terminalEnvelope = (kind: SynthesizedTerminal): StreamFrame =>
          (kind.kind === 'completed'
            ? stamp({ type: 'response.completed', response: buildResponse('completed', { isTerminal: true }) })
            : kind.kind === 'failed'
              ? stamp({ type: 'response.failed', response: buildResponse('failed', { isTerminal: true, error: kind.error }) })
              : stamp({ type: 'response.incomplete', response: buildResponse('incomplete', { isTerminal: true, incompleteDetails: kind.incompleteDetails }) }));
        function* emitFailureAndTerminal(failure: UnstampedErrorEvent): Generator<StreamFrame> {
          const stamped = { ...failure, sequence_number: sequenceNumber++ } as Extract<OpenAIResponsesStreamEventEx, { type: 'error' }>;
          yield ok(stamped);
          const { type: _type, sequence_number: _seq, ...fields } = stamped;
          const payload = ('error' in fields && isJsonObject(fields.error) ? fields.error : fields) as OpenAIResponsesErrorPayload;
          const error: OpenAIResponsesErrorEx | null = typeof payload.code === 'string' ? { ...payload, code: payload.code, message: payload.message } : null;
          yield terminalEnvelope({ kind: 'failed', error });
        }

        try {
          while (true) {
            const isFirstTurn = loopState.iterationCount === 1;
            const dispatchedSlots: Array<{ readonly functionCall: OpenAIResponsesOutputFunctionCallEx; readonly slot: HostedToolResultSlot; readonly outputIndex: number; readonly carrierIndex: number; readonly carrierId: string }> = [];
            let sawClientToolCall = false;
            let sawRejectedHostedCall = false;
            let sawAnswerOutput = false;
            let turnUsage: OpenAIResponsesUsage | undefined;
            let deferring = false;
            const openItems = new Map<number, { readonly index: number; readonly id?: string }>();
            const pendingCalls = new Map<number, { readonly deferred: boolean; readonly intercepted: boolean; readonly added: OpenAIResponsesOutputFunctionCallEx | OpenAIResponsesOutputCustomToolCall; readonly events: OpenAIResponsesStreamEventEx[]; done?: OpenAIResponsesOutputItemEx }>();

            const captureSnapshot = (response: OpenAIResponsesResultEx): void => {
              upstreamSnapshot = response;
              if (isFirstTurn) {
                firstTurnTools ??= response.tools;
                firstTurnChoice = response.tool_choice;
                firstTurnMaxCalls = response.max_tool_calls;
              }
            };
            const forwardAddedItem = (upstreamIndex: number, addedItem: OpenAIResponsesOutputItemEx): StreamFrame => {
              if (addedItem.type === 'function_call' || addedItem.type === 'custom_tool_call') sawClientToolCall = true;
              if (addedItem.type !== 'reasoning') sawAnswerOutput = true;
              const downstreamIndex = nextOutputIndex++;
              const wireId = 'id' in addedItem && typeof addedItem.id === 'string' && addedItem.id.length > 0 ? addedItem.id : undefined;
              const itemId = wireId ?? (addedItem.type === 'message' ? createRandomOpenAIResponsesItemId('message') : undefined);
              openItems.set(upstreamIndex, itemId === undefined ? { index: downstreamIndex } : { index: downstreamIndex, id: itemId });
              return stamp({ type: 'response.output_item.added', output_index: downstreamIndex, item: itemId !== undefined && wireId !== itemId ? { ...addedItem, id: itemId } : addedItem });
            };
            const rewriteIndexedEvent = (event: OpenAIResponsesStreamEventEx): OpenAIResponsesStreamEventEx | null => {
              if (!('output_index' in event)) return null;
              const upstreamIndex = readSafeJsonInteger(event.output_index);
              if (upstreamIndex === undefined) return null;
              let downstream = openItems.get(upstreamIndex);
              if (downstream === undefined) {
                downstream = { index: nextOutputIndex++ };
                openItems.set(upstreamIndex, downstream);
              }
              return { ...event, output_index: downstream.index, ...('item_id' in event && typeof event.item_id === 'string' && downstream.id !== undefined ? { item_id: downstream.id } : {}) };
            };
            const forwardDoneItem = (upstreamIndex: number, item: OpenAIResponsesOutputItemEx): StreamFrame | null => {
              const downstream = openItems.get(upstreamIndex);
              if (downstream === undefined) return null;
              const wireId = 'id' in item ? item.id : undefined;
              const doneItem = downstream.id !== undefined && wireId !== downstream.id ? { ...item, id: downstream.id } : item;
              output[downstream.index] = doneItem;
              return stamp({ type: 'response.output_item.done', output_index: downstream.index, item: doneItem });
            };
            function* forwardBufferedCall(upstreamIndex: number, addedItem: OpenAIResponsesOutputItemEx, events: readonly OpenAIResponsesStreamEventEx[], doneItem?: OpenAIResponsesOutputItemEx): Generator<StreamFrame> {
              yield forwardAddedItem(upstreamIndex, addedItem);
              for (const buffered of events) {
                const rewritten = rewriteIndexedEvent(buffered);
                if (rewritten !== null) yield stamp(rewritten);
              }
              const doneFrame = doneItem === undefined ? null : forwardDoneItem(upstreamIndex, doneItem);
              if (doneFrame !== null) yield doneFrame;
            }
            function* resolvePendingCall(upstreamIndex: number, entry: NonNullable<ReturnType<typeof pendingCalls.get>>): Generator<StreamFrame> {
              if (!entry.intercepted) {
                yield* forwardBufferedCall(upstreamIndex, entry.added, entry.events, entry.done);
                return;
              }
              const done = entry.done!;
              if (done.type !== 'function_call' || entry.added.type !== 'function_call' || done.name !== entry.added.name || done.call_id !== entry.added.call_id || done.id !== entry.added.id) {
                throw new Error('Upstream changed a server-tool function identity before closing its call.');
              }
              const finalDispatcher = done.namespace === undefined ? dispatchers.get(done.name) : undefined;
              if (finalDispatcher === undefined) {
                const itemId = entry.added.id ?? done.id;
                const doneItem: OpenAIResponsesOutputFunctionCallEx = itemId === undefined ? done : { ...done, id: itemId };
                yield* forwardBufferedCall(upstreamIndex, { ...doneItem, arguments: '', status: 'in_progress' }, entry.events, doneItem);
                return;
              }
              // Several calls may arrive in one batch. Reserve before dispatch so a
              // rejected call neither starts work nor consumes a stream output index.
              if (!allowsHostedCall(currentPayload.tool_choice, done.name) || !reserveHostedCall(loopState)) {
                sawRejectedHostedCall = true;
                return;
              }
              const slot = finalDispatcher({ intercepted: { functionCall: done, parsedArguments: parseServerToolArguments(done.arguments) }, loopState, currentInput: currentPayload.input, producerCtx });
              const carrierIndex = nextOutputIndex++;
              const outputIndex = nextOutputIndex++;
              const carrierId = createRandomOpenAIResponsesItemId('reasoning');
              dispatchedSlots.push({ functionCall: done, slot, outputIndex, carrierIndex, carrierId });
              yield stamp({ type: 'response.output_item.added', output_index: carrierIndex, item: { type: 'reasoning', id: carrierId, summary: [] } });
              const startFrames = slot.itemType === 'web_search_call'
                ? webSearchCallLifecycleEvents({ type: 'web_search_call', id: slot.id, status: 'in_progress' }, outputIndex).startFrames
                : imageGenerationCallLifecycleEvents({ type: 'image_generation_call', id: slot.id, status: 'in_progress', result: null }, outputIndex).startFrames;
              for (const frame of startFrames) yield stamp(frame);
            }
            function* flushPendingCalls(onlyNonIntercepted: boolean): Generator<StreamFrame> {
              for (const [upstreamIndex, entry] of pendingCalls) {
                if (entry.intercepted && (onlyNonIntercepted || entry.done === undefined)) continue;
                pendingCalls.delete(upstreamIndex);
                yield* resolvePendingCall(upstreamIndex, entry);
              }
            }

            let terminalOutcome: SynthesizedTerminal | { readonly kind: 'error' } | { readonly kind: 'stream-error'; readonly error: OperationStreamError };
            try {
              let terminal: SynthesizedTerminal | undefined;
              let sawErrorEvent = false;
              let streamError: OperationStreamError | undefined;
              try {
                for await (const item of turns.reader) {
                  if (!item.ok) {
                    yield* flushPendingCalls(true);
                    streamError = item.error;
                    break;
                  }
                  const event = item.value;
                  if (event.type === 'error' || event.type === 'response.completed' || event.type === 'response.failed' || event.type === 'response.incomplete') {
                    yield* flushPendingCalls(false);
                    if (event.type === 'error') {
                      sawErrorEvent = true;
                      yield stamp(event);
                    } else {
                      if (event.type !== 'response.completed' && lastSeenModel === null && typeof event.response.model === 'string' && event.response.model.length > 0) {
                        lastSeenModel = event.response.model;
                      }
                      captureSnapshot(event.response);
                      turnUsage = event.response.usage ?? undefined;
                      terminal = event.type === 'response.completed'
                        ? { kind: 'completed' }
                        : event.type === 'response.failed' ? { kind: 'failed', error: event.response.error } : { kind: 'incomplete', incompleteDetails: event.response.incomplete_details };
                    }
                    continue;
                  }
                  if (event.type === 'response.queued' || event.type === 'response.created') {
                    if (typeof event.response.model === 'string' && event.response.model.length > 0) lastSeenModel = event.response.model;
                    captureSnapshot(event.response);
                    requireModel();
                    if (isFirstTurn) {
                      const response = buildResponse(event.type === 'response.queued' ? 'queued' : 'in_progress', { isTerminal: false });
                      yield stamp(event.type === 'response.queued' ? { type: 'response.queued', response } : { type: 'response.created', response });
                    }
                    continue;
                  }
                  if (event.type === 'response.in_progress') {
                    if (isFirstTurn) yield stamp({ type: 'response.in_progress', response: buildResponse('in_progress', { isTerminal: false }) });
                    continue;
                  }
                  if (event.type === 'response.output_item.added') {
                    const upstreamIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
                    const addedItem = event.item;
                    if (isNativeHostedToolOrCall(addedItem)) reserveHostedCall(loopState);
                    if (addedItem.type === 'function_call' && addedItem.namespace === undefined && dispatchers.has(addedItem.name)) deferring = true;
                    if ((addedItem.type === 'function_call' || addedItem.type === 'custom_tool_call')
                      && (deferring || (addedItem.type === 'function_call' && dispatchers.has(addedItem.name)))) {
                      const isIntercepted = addedItem.type === 'function_call' && dispatchers.has(addedItem.name);
                      pendingCalls.set(upstreamIndex, { deferred: deferring, intercepted: isIntercepted, added: addedItem, events: [] });
                    } else {
                      yield forwardAddedItem(upstreamIndex, addedItem);
                    }
                    continue;
                  }
                  if (event.type === 'response.output_item.done') {
                    const upstreamIndex = requireNonNegativeSafeJsonInteger(event.output_index, 'OpenAI Responses output_index');
                    const pending = pendingCalls.get(upstreamIndex);
                    if (pending !== undefined) {
                      pending.done = event.item;
                      if (!pending.deferred) {
                        pendingCalls.delete(upstreamIndex);
                        yield* resolvePendingCall(upstreamIndex, pending);
                      }
                    } else {
                      const doneFrame = forwardDoneItem(upstreamIndex, event.item);
                      if (doneFrame !== null) yield doneFrame;
                    }
                    continue;
                  }
                  const pendingIndex = 'output_index' in event ? readSafeJsonInteger(event.output_index) : undefined;
                  const pending = pendingIndex === undefined ? undefined : pendingCalls.get(pendingIndex);
                  if (pending !== undefined) {
                    pending.events.push(event);
                    continue;
                  }
                  // https://github.com/openai/openai-node/blob/d77cf24d9f3885739c6cba76bc009abf0ab97428/src/lib/responses/ResponseAccumulator.ts#L382-L386
                  if ((event.type as string) === 'ping' || (event.type as string) === 'keepalive') continue;
                  const rewritten = rewriteIndexedEvent(event);
                  if (rewritten !== null) {
                    if ('item' in rewritten && rewritten.item !== undefined && typeof rewritten.output_index === 'number' && (rewritten.type.endsWith('.added') || rewritten.type.endsWith('.done'))) {
                      output[rewritten.output_index] = rewritten.item;
                    }
                    yield stamp(rewritten);
                    continue;
                  }
                  yield stamp(event);
                }
              } catch (error) {
                yield* flushPendingCalls(true);
                throw error;
              }

              if (streamError !== undefined) {
                terminalOutcome = { kind: 'stream-error', error: streamError };
              } else {
                yield* flushPendingCalls(false);
                if (producer.signal.aborted && terminal === undefined) {
                  terminalOutcome = { kind: 'stream-error', error: abortedFailure(producer.signal.reason) };
                } else {
                  const eofMessage = lastSeenModel === null ? 'Upstream stream ended without a terminal event (no response.created observed)' : 'Upstream stream ended without a terminal event.';
                  let resolved: SynthesizedTerminal | { readonly kind: 'error' } = terminal ?? (sawErrorEvent ? { kind: 'error' } : { kind: 'failed', error: { message: eofMessage, code: 'server_error' } });
                  if (pendingCalls.size > 0) {
                    const priorLabel = resolved.kind === 'error' ? 'an error event' : lastSeenModel === null ? 'a pre-shell bare error' : `response.${resolved.kind}`;
                    requireModel();
                    resolved = { kind: 'failed', error: { message: `Upstream emitted ${priorLabel} without closing shim call items at upstream output_index ${[...pendingCalls.keys()].join(', ')}.`, code: 'server_error' } };
                  }
                  terminalOutcome = resolved;
                }
              }
            } finally {
              turns.release();
            }

            accumulatedUsage = sumOpenAIResponsesUsage(accumulatedUsage, turnUsage);

            if (terminalOutcome.kind === 'stream-error') {
              const streamErr = terminalOutcome.error;
              if (isAbortedOperationStreamError(streamErr) || producer.signal.aborted || lastSeenModel === null) yield err(streamErr);
              else yield* emitFailureAndTerminal({ type: 'error', code: 'server_error', message: `Upstream stream failed mid-response: ${openaiResponsesStreamErrorMessage(streamErr)}`, param: null, provider_specific_fields: internalDebugErrorFields(toInternalDebugError(operationStreamErrorToError(streamErr))) });
              return;
            }

            if (producer.signal.aborted) {
              yield err(abortedFailure(producer.signal.reason));
              return;
            }

            for (const { functionCall, slot, outputIndex, carrierIndex, carrierId } of dispatchedSlots) {
              const lifecycle = slot.run();
              let step = await lifecycle.next();
              while (!step.done) {
                yield stamp({ ...step.value, output_index: outputIndex, item_id: slot.id });
                step = await lifecycle.next();
              }
              if ('aborted' in step.value) {
                yield err(abortedFailure(step.value.reason));
                return;
              }
              const slotResult = step.value;
              const replayItem: OpenAIResponsesOutputItemEx = {
                type: 'reasoning',
                id: carrierId,
                summary: [],
                encrypted_content: await replayCodec.encode({
                  v: SERVER_TOOL_REPLAY_VERSION,
                  type: slotResult.item.type,
                  functionCall,
                  ...(slotResult.replayData === undefined ? {} : { data: slotResult.replayData }),
                }),
              };
              output[carrierIndex] = replayItem;
              yield stamp({ type: 'response.output_item.done', output_index: carrierIndex, item: replayItem });
              output[outputIndex] = slotResult.item;
              const endFrames = slotResult.item.type === 'web_search_call'
                ? webSearchCallLifecycleEvents(slotResult.item, outputIndex).endFrames
                : imageGenerationCallLifecycleEvents(slotResult.item, outputIndex).endFrames;
              for (const frame of endFrames) yield stamp(frame);
            }

            if (terminalOutcome.kind !== 'completed') {
              if (terminalOutcome.kind !== 'error') yield terminalEnvelope(terminalOutcome);
              return;
            }
            if (dispatchedSlots.length === 0 || sawClientToolCall) {
              if (sawRejectedHostedCall && !sawAnswerOutput) {
                yield* emitFailureAndTerminal({ type: 'error', code: 'server_error', message: 'Upstream model only invoked disallowed hosted tools and produced no answer.', param: null });
              } else {
                yield terminalEnvelope({ kind: 'completed' });
              }
              return;
            }

            const nextCanonicalInput: CanonicalOpenAIResponsesInputItem<TextValue>[] = [
              ...canonicalInput,
              ...output.filter((item): item is OpenAIResponsesOutputItemEx => item !== undefined).map(item => item as CanonicalOpenAIResponsesInputItem<TextValue>),
            ];
            const expandedInput = await expandServerToolHistory(nextCanonicalInput, active, replayCodec);
            if (loopState.remainingToolCalls !== undefined && loopState.remainingToolCalls <= 0) {
              currentPayload = afterHostedBudget({ ...currentPayload, input: expandedInput }, dispatchers);
            } else {
              const { max_tool_calls: _priorMax, ...withoutMax } = currentPayload;
              // https://developers.openai.com/api/reference/resources/responses/methods/create
              const nextToolChoice = demoteForcedChoice
                ? (typeof currentPayload.tool_choice === 'object' && currentPayload.tool_choice?.type === 'allowed_tools' ? { ...currentPayload.tool_choice, mode: 'auto' as const } : 'auto' as const)
                : currentPayload.tool_choice;
              currentPayload = {
                ...withoutMax,
                input: expandedInput,
                ...(loopState.remainingToolCalls !== undefined ? { max_tool_calls: loopState.remainingToolCalls } : {}),
                ...(nextToolChoice !== undefined ? { tool_choice: nextToolChoice } : {}),
              };
            }
            loopState.iterationCount += 1;

            if (producer.signal.aborted) {
              yield err(abortedFailure(producer.signal.reason));
              return;
            }
            const opError = await turns.next(producer.next({ ...requestBase, payload: currentPayload }));
            if (opError) {
              if (opError.kind === 'aborted') yield err(abortedFailure(opError.reason));
              else yield* emitFailureAndTerminal(errorEventFromOperationError(opError));
              return;
            }
          }
        } finally {
          for (const call of activeCalls) releaseCall(call);
          turns.release();
        }
      })(), { moveResources: [firstStream] });

    return { ...firstRes, response: operationOk(firstHead, wrappedStream) };
  },
});
