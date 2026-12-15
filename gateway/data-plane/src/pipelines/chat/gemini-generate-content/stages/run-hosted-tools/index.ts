import { toInternalDebugError } from '../../../../../shared/internal-error.ts';
import {
  isAbortedOperationStreamError,
  operationStreamErrorToError,
  type GatewayServices,
} from '../../../../common/index.ts';
import { sidecarCodecFactoryFor, SidecarDomain } from '../../../common/index.ts';
import {
  geminiGenerateContentGatewayError,
  internalGeminiGenerateContentErrorPayload,
  operationErrorToGeminiGenerateContentErrorEvent,
} from '../../lib/errors.ts';
import { sumGeminiGenerateContentUsage } from '../../lib/usage.ts';
import { googleSearchHostedTool } from './google-search.ts';
import { urlContextHostedTool } from './url-context.ts';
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
import { isJsonObject, type TextValue } from '@floway-dev/protocols/common';
import {
  appendGeminiGenerateContentPart,
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  hasGeminiGenerateContentPartData,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentPromptBlockReason,
  isGeminiGenerateContentTerminalFinishReason,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentContent,
  type GeminiGenerateContentErrorResponse,
  type GeminiGenerateContentFunctionCall,
  type GeminiGenerateContentFunctionDeclaration,
  type GeminiGenerateContentPart,
  type GeminiGenerateContentPayload,
  type GeminiGenerateContentResult,
  type GeminiGenerateContentStreamEvent,
  type GeminiGenerateContentToolConfig,
  type GeminiGenerateContentToolGroup,
  type GeminiGenerateContentUsageMetadata,
} from '@floway-dev/protocols/gemini-generate-content';
import type { SidecarCodec } from '@floway-dev/translate';
import {
  operationOk,
  type OperationError,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
} from '@floway-dev/upstream';

interface HostedToolSubRequestHandle<O> {
  readonly response: O;
  readonly release: () => void;
}

export interface GeminiHostedToolProducerContext {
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

export interface GeminiHostedToolLoopState {
  iterationCount: number;
}

export interface GeminiHostedToolCandidateCollector {
  readonly record: (metadata: unknown) => void;
  readonly applyToCandidate: (candidate: GeminiGenerateContentCandidate) => GeminiGenerateContentCandidate;
}

export interface GeminiHostedToolExecutionResult {
  readonly response: Record<string, unknown>;
  readonly toolType: string;
  readonly toolCallArgs: Record<string, unknown>;
  readonly toolResponse?: Record<string, unknown>;
  readonly metadata?: unknown;
  readonly replayData?: unknown;
}

export type GeminiHostedToolExecutionReturn =
  | GeminiHostedToolExecutionResult
  | { readonly aborted: true; readonly reason?: unknown };

export interface GeminiHostedToolSlot {
  readonly id: string;
  readonly run: () => Promise<GeminiHostedToolExecutionReturn>;
}

export interface GeminiHostedToolHistoryInvocation {
  readonly toolType: string;
  readonly id?: string;
  readonly args?: Record<string, unknown>;
  readonly response?: Record<string, unknown>;
}

export type GeminiHostedToolHistoryExpansion = (
  | { readonly callSource: 'replay' }
  | { readonly callSource: 'synthesized'; readonly synthesizedCall: { readonly id?: string; readonly args: Record<string, unknown> } }
) & {
  readonly response: Record<string, unknown>;
};

export interface GeminiHostedToolDispatchSpec {
  readonly toolKeys: readonly (keyof GeminiGenerateContentToolGroup)[];
  readonly toolTypes: readonly string[];
  buildFunctionDeclaration(toolName: string): GeminiGenerateContentFunctionDeclaration;
  readonly createCollector?: () => GeminiHostedToolCandidateCollector;
  readonly dispatcher: (args: {
    readonly call: GeminiGenerateContentFunctionCall;
    readonly loopState: GeminiHostedToolLoopState;
    readonly producerCtx: GeminiHostedToolProducerContext;
  }) => GeminiHostedToolSlot;
}

type GeminiHostedToolPrepareResult =
  | { readonly type: 'inactive' }
  | { readonly type: 'invalid-request'; readonly message: string }
  | {
    readonly type: 'active';
    readonly baseToolName: string;
    readonly consumedToolConfigKeys?: readonly (keyof GeminiGenerateContentToolConfig)[];
    readonly expandHistoryInvocation?: (
      invocation: GeminiHostedToolHistoryInvocation,
      replay?: { readonly data: unknown },
    ) => GeminiHostedToolHistoryExpansion | undefined;
    readonly hosted?: GeminiHostedToolDispatchSpec;
  };

interface GeminiHostedToolPrepareContext {
  readonly payload: GeminiGenerateContentPayload<TextValue>;
  readonly model: UpstreamModel;
  readonly scope: Pick<Scope, 'signal'> & { readonly services: GatewayServices };
}

export type GeminiHostedToolRegistration = (
  context: GeminiHostedToolPrepareContext,
) => GeminiHostedToolPrepareResult | Promise<GeminiHostedToolPrepareResult>;

type ActiveHostedTool = Extract<GeminiHostedToolPrepareResult, { readonly type: 'active' }> & {
  readonly toolName: string;
};

interface GeminiHostedToolReplayPayload {
  readonly v: 1;
  readonly toolType: string;
  readonly functionCall: GeminiGenerateContentFunctionCall;
  readonly upstreamThoughtSignature?: string;
  readonly data?: unknown;
}

const SERVER_TOOL_REPLAY_VERSION = 1;

const isHostedToolReplayPayload = (value: unknown): value is GeminiHostedToolReplayPayload =>
  isJsonObject(value)
  && value.v === SERVER_TOOL_REPLAY_VERSION
  && typeof value.toolType === 'string'
  && isJsonObject(value.functionCall)
  && typeof value.functionCall.name === 'string'
  && (value.upstreamThoughtSignature === undefined || typeof value.upstreamThoughtSignature === 'string');

interface DispatchedSlot {
  readonly toolName: string;
  readonly call: GeminiGenerateContentFunctionCall;
  readonly upstreamThoughtSignature?: string;
  readonly slot: GeminiHostedToolSlot;
}

const resolveServerToolName = (
  baseName: string,
  payload: GeminiGenerateContentPayload<TextValue>,
  alreadyAllocated: ReadonlySet<string>,
): string => {
  const MAX_ATTEMPTS = 1000;
  const taken = new Set<string>(alreadyAllocated);
  for (const group of payload.tools ?? []) {
    for (const decl of group.functionDeclarations ?? []) taken.add(decl.name);
  }
  for (const content of payload.contents ?? []) {
    for (const part of content.parts ?? []) {
      if (part.functionCall?.name) taken.add(part.functionCall.name);
      if (part.functionResponse?.name) taken.add(part.functionResponse.name);
    }
  }
  for (const allowed of payload.toolConfig?.functionCallingConfig?.allowedFunctionNames ?? []) {
    taken.add(allowed);
  }
  if (!taken.has(baseName)) return baseName;
  for (let i = 2; i <= MAX_ATTEMPTS; i += 1) {
    const candidate = `${baseName}_${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  throw new Error(`Unable to resolve a free server tool function name for ${baseName}`);
};

const rewriteToolsAndConfig = (
  payload: GeminiGenerateContentPayload<TextValue>,
  active: readonly ActiveHostedTool[],
): {
  readonly payload: GeminiGenerateContentPayload<TextValue>;
  readonly demoteForcedModeAfterFirstTurn: boolean;
} => {
  const keysToStrip = new Set<string>();
  const helperDeclarations: GeminiGenerateContentFunctionDeclaration[] = [];
  const helperNames: string[] = [];
  const consumedToolConfigKeys = new Set<keyof GeminiGenerateContentToolConfig>([
    'includeServerSideToolInvocations',
  ]);

  for (const entry of active) {
    for (const key of entry.consumedToolConfigKeys ?? []) consumedToolConfigKeys.add(key);
    if (entry.hosted === undefined) continue;
    for (const key of entry.hosted.toolKeys) keysToStrip.add(key);
    helperDeclarations.push(entry.hosted.buildFunctionDeclaration(entry.toolName));
    helperNames.push(entry.toolName);
  }

  let hasClientFunctionDeclarations = false;
  let firstReplacedGroupIndex = -1;
  const rewrittenGroups: GeminiGenerateContentToolGroup[] = [];

  for (const group of payload.tools ?? []) {
    if ((group.functionDeclarations?.length ?? 0) > 0) {
      hasClientFunctionDeclarations = true;
    }
    let strippedAny = false;
    const nextGroup: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(group)) {
      if (value === undefined) continue;
      if (keysToStrip.has(key)) {
        strippedAny = true;
        continue;
      }
      nextGroup[key] = value;
    }
    if (strippedAny && firstReplacedGroupIndex === -1) {
      firstReplacedGroupIndex = rewrittenGroups.length;
    }
    if (Object.keys(nextGroup).length > 0) {
      rewrittenGroups.push(nextGroup as GeminiGenerateContentToolGroup);
    }
  }

  if (helperDeclarations.length > 0) {
    const insertAt = firstReplacedGroupIndex === -1 ? rewrittenGroups.length : firstReplacedGroupIndex;
    rewrittenGroups.splice(insertAt, 0, { functionDeclarations: helperDeclarations });
  }

  let nextToolConfig = payload.toolConfig;
  let demoteForcedModeAfterFirstTurn = false;
  if (nextToolConfig !== undefined) {
    const {
      functionCallingConfig: rawFcConfig,
      ...rawRestToolConfig
    } = nextToolConfig;
    let nextFcConfig = rawFcConfig;

    if (nextFcConfig !== undefined && helperNames.length > 0) {
      if (nextFcConfig.mode === 'NONE') {
        // `FunctionCallingConfig.Mode.NONE` suppresses client `functionDeclarations` while
        // keeping server-side built-in tools callable. Retain all client declarations in
        // `tools` so prompt-prefix caching stays intact, and restrict callable functions to
        // shimmed server helpers via `VALIDATED` + `allowedFunctionNames` when client
        // declarations are present.
        // Reference: https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/ai/generativelanguage/v1beta/content.proto#L481-L483
        nextFcConfig = hasClientFunctionDeclarations
          ? { ...nextFcConfig, mode: 'VALIDATED', allowedFunctionNames: [...helperNames] }
          : undefined;
      } else if (nextFcConfig.mode === 'ANY' && !hasClientFunctionDeclarations) {
        nextFcConfig = undefined;
      } else {
        if (nextFcConfig.mode === 'ANY') {
          demoteForcedModeAfterFirstTurn = true;
        }
        if (nextFcConfig.allowedFunctionNames !== undefined && nextFcConfig.allowedFunctionNames.length > 0) {
          nextFcConfig = {
            ...nextFcConfig,
            allowedFunctionNames: [...new Set([...nextFcConfig.allowedFunctionNames, ...helperNames])],
          };
        }
      }
    }

    const builtConfig: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rawRestToolConfig)) {
      if (value === undefined || consumedToolConfigKeys.has(key as keyof GeminiGenerateContentToolConfig)) continue;
      builtConfig[key] = value;
    }
    if (nextFcConfig !== undefined) {
      builtConfig.functionCallingConfig = nextFcConfig;
    }
    nextToolConfig = Object.keys(builtConfig).length > 0
      ? (builtConfig as GeminiGenerateContentToolConfig)
      : undefined;
  }

  const { tools: _prevTools, toolConfig: _prevToolConfig, ...restPayload } = payload;
  return {
    payload: {
      ...restPayload,
      ...(rewrittenGroups.length > 0 ? { tools: rewrittenGroups } : {}),
      ...(nextToolConfig !== undefined ? { toolConfig: nextToolConfig } : {}),
    },
    demoteForcedModeAfterFirstTurn,
  };
};

// Expands client-echoed `toolCall` / `toolResponse` server-tool invocation
// parts (emitted when `toolConfig.includeServerSideToolInvocations === true`)
// into standard `model` `functionCall` + `user` `functionResponse` turns.
const expandServerToolHistory = async (
  contents: readonly GeminiGenerateContentContent<TextValue>[],
  active: readonly ActiveHostedTool[],
  codec: SidecarCodec,
): Promise<GeminiGenerateContentContent<TextValue>[]> => {
  const hasAnyInvocation = contents.some(content =>
    content.role === 'model'
    && (content.parts ?? []).some(part => part.toolCall !== undefined || part.toolResponse !== undefined));
  if (!hasAnyInvocation) return [...contents];

  const out: GeminiGenerateContentContent<TextValue>[] = [];

  for (const content of contents) {
    if (content.role !== 'model' || content.parts === undefined || content.parts.length === 0) {
      out.push(content);
      continue;
    }

    const hasInvocation = content.parts.some(part => part.toolCall !== undefined || part.toolResponse !== undefined);
    if (!hasInvocation) {
      out.push(content);
      continue;
    }

    const decodedByPartIndex = new Map<number, GeminiHostedToolReplayPayload>();
    await Promise.all(content.parts.map(async (part, index) => {
      if (typeof part.thoughtSignature !== 'string' || part.thoughtSignature === '') return;
      const decoded = await codec.decode(part.thoughtSignature);
      if (decoded === undefined) return;
      if (!isHostedToolReplayPayload(decoded)) {
        throw new TypeError('Invalid hosted-tool replay data');
      }
      decodedByPartIndex.set(index, decoded);
    }));

    const replayById = new Map<string, GeminiHostedToolReplayPayload>();
    const wireResponseById = new Map<string, Record<string, unknown>>();
    const unkeyedReplays: Array<{ readonly payload: GeminiHostedToolReplayPayload; used: boolean }> = [];
    for (const [index, part] of content.parts.entries()) {
      const decoded = decodedByPartIndex.get(index);
      const partId = part.toolResponse?.id ?? part.toolCall?.id;
      if (part.toolResponse?.id !== undefined && part.toolResponse.response !== undefined) {
        wireResponseById.set(part.toolResponse.id, part.toolResponse.response);
      }
      if (decoded === undefined) continue;
      if (partId !== undefined) {
        replayById.set(partId, decoded);
      } else {
        unkeyedReplays.push({ payload: decoded, used: false });
      }
    }

    const takeReplay = (
      partIndex: number,
      id: string | undefined,
      toolType: string,
    ): GeminiHostedToolReplayPayload | undefined => {
      const direct = decodedByPartIndex.get(partIndex);
      if (direct?.toolType === toolType) return direct;
      if (id !== undefined) {
        const byId = replayById.get(id);
        if (byId?.toolType === toolType) return byId;
      }
      const queued = unkeyedReplays.find(entry => !entry.used && entry.payload.toolType === toolType);
      if (queued !== undefined) {
        queued.used = true;
        return queued.payload;
      }
      return undefined;
    };

    const resolveExpansion = (
      invocation: GeminiHostedToolHistoryInvocation,
      replay: GeminiHostedToolReplayPayload | undefined,
    ): {
      readonly functionCall: GeminiGenerateContentFunctionCall;
      readonly upstreamThoughtSignature?: string;
      readonly response: Record<string, unknown>;
    } | undefined => {
      const toolReplay = replay === undefined ? undefined : { data: replay.data };
      for (const entry of active) {
        const expansion = entry.expandHistoryInvocation?.(invocation, toolReplay);
        if (expansion === undefined) continue;
        if (expansion.callSource === 'replay') {
          if (replay === undefined) {
            throw new TypeError('Hosted-tool history expansion matched an absent replay');
          }
          return {
            functionCall: replay.functionCall,
            ...(replay.upstreamThoughtSignature !== undefined
              ? { upstreamThoughtSignature: replay.upstreamThoughtSignature }
              : {}),
            response: expansion.response,
          };
        }
        return {
          functionCall: {
            name: entry.toolName,
            ...(expansion.synthesizedCall.id === undefined ? {} : { id: expansion.synthesizedCall.id }),
            args: expansion.synthesizedCall.args,
          },
          response: expansion.response,
        };
      }
      return undefined;
    };

    interface ResolvedPendingCall {
      readonly toolType: string;
      readonly functionCall: GeminiGenerateContentFunctionCall;
      readonly response: Record<string, unknown>;
      consumed: boolean;
    }

    let pendingModelParts: GeminiGenerateContentPart<TextValue>[] = [];
    const pendingCallsById = new Map<string, ResolvedPendingCall>();
    const pendingCallQueue: ResolvedPendingCall[] = [];

    const flushModelParts = (): void => {
      if (pendingModelParts.length === 0) return;
      out.push({ role: 'model', parts: pendingModelParts });
      pendingModelParts = [];
    };

    const pendingResponses: GeminiGenerateContentPart<TextValue>[] = [];
    const flushResponses = (): void => {
      if (pendingResponses.length === 0) return;
      flushModelParts();
      out.push({ role: 'user', parts: [...pendingResponses] });
      pendingResponses.length = 0;
    };

    for (let index = 0; index < content.parts.length; index += 1) {
      const part = content.parts[index]!;

      if (part.toolCall !== undefined) {
        const wireResponse = part.toolCall.id !== undefined ? wireResponseById.get(part.toolCall.id) : undefined;
        const replay = takeReplay(index, part.toolCall.id, part.toolCall.toolType);
        const resolved = resolveExpansion({
          toolType: part.toolCall.toolType,
          ...(part.toolCall.id === undefined ? {} : { id: part.toolCall.id }),
          ...(part.toolCall.args === undefined ? {} : { args: part.toolCall.args }),
          ...(wireResponse === undefined ? {} : { response: wireResponse }),
        }, replay);
        if (resolved === undefined) {
          pendingModelParts.push(part);
          continue;
        }
        pendingModelParts.push({
          functionCall: resolved.functionCall,
          ...(resolved.upstreamThoughtSignature !== undefined
            ? { thoughtSignature: resolved.upstreamThoughtSignature }
            : {}),
        });
        const pendingEntry: ResolvedPendingCall = {
          toolType: part.toolCall.toolType,
          functionCall: resolved.functionCall,
          response: resolved.response,
          consumed: false,
        };
        if (part.toolCall.id !== undefined) {
          pendingCallsById.set(part.toolCall.id, pendingEntry);
        }
        pendingCallQueue.push(pendingEntry);
        continue;
      }

      if (part.toolResponse !== undefined) {
        const matchedPending = (part.toolResponse.id !== undefined
          ? pendingCallsById.get(part.toolResponse.id)
          : undefined)
          ?? pendingCallQueue.find(entry => !entry.consumed && entry.toolType === part.toolResponse!.toolType);
        if (matchedPending !== undefined) {
          matchedPending.consumed = true;
          pendingResponses.push({
            functionResponse: {
              name: matchedPending.functionCall.name,
              ...(matchedPending.functionCall.id === undefined ? {} : { id: matchedPending.functionCall.id }),
              response: matchedPending.response,
            },
          });
          continue;
        }

        const replay = takeReplay(index, part.toolResponse.id, part.toolResponse.toolType);
        const resolved = resolveExpansion({
          toolType: part.toolResponse.toolType,
          ...(part.toolResponse.id === undefined ? {} : { id: part.toolResponse.id }),
          ...(part.toolResponse.response === undefined ? {} : { response: part.toolResponse.response }),
        }, replay);
        if (resolved === undefined) {
          pendingModelParts.push(part);
          continue;
        }
        pendingModelParts.push({
          functionCall: resolved.functionCall,
          ...(resolved.upstreamThoughtSignature !== undefined
            ? { thoughtSignature: resolved.upstreamThoughtSignature }
            : {}),
        });
        pendingResponses.push({
          functionResponse: {
            name: resolved.functionCall.name,
            ...(resolved.functionCall.id === undefined ? {} : { id: resolved.functionCall.id }),
            response: resolved.response,
          },
        });
        continue;
      }

      if (pendingResponses.length > 0) {
        flushResponses();
      }
      pendingModelParts.push(part);
    }

    flushResponses();
    flushModelParts();
  }

  return out;
};

interface TurnSummary {
  readonly rawModelParts: GeminiGenerateContentPart[];
  readonly dispatchedSlots: DispatchedSlot[];
  readonly pendingClientCalls: GeminiGenerateContentPart[];
  readonly pendingSignatureOnlyParts: GeminiGenerateContentPart[];
  readonly sawServerToolCall: boolean;
  readonly sawClientToolCall: boolean;
  readonly turnUsage: GeminiGenerateContentUsageMetadata | undefined;
  readonly lastResponseId: string | undefined;
  readonly lastModelVersion: string | undefined;
  readonly terminalCandidate: GeminiGenerateContentCandidate | undefined;
  readonly promptFeedback: GeminiGenerateContentResult['promptFeedback'];
  readonly terminalStatus:
    | { readonly kind: 'finished' }
    | { readonly kind: 'blocked' }
    | { readonly kind: 'error'; readonly event: GeminiGenerateContentErrorResponse }
    | { readonly kind: 'stream-error'; readonly error: OperationStreamError }
    | { readonly kind: 'incomplete-stream' };
}

const isSignatureOnlyPart = (part: GeminiGenerateContentPart): boolean =>
  !hasGeminiGenerateContentPartData(part) && part.thoughtSignature !== undefined;

const consumeTurnStreaming = async function* (args: {
  readonly reader: StreamReader<GeminiGenerateContentStreamEvent, OperationStreamError>;
  readonly dispatchers: ReadonlyMap<string, GeminiHostedToolDispatchSpec['dispatcher']>;
  readonly loopState: GeminiHostedToolLoopState;
  readonly producerCtx: GeminiHostedToolProducerContext;
}): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>, TurnSummary> {
  const { reader, dispatchers, loopState, producerCtx } = args;
  const rawModelParts: GeminiGenerateContentPart[] = [];
  const dispatchedSlots: DispatchedSlot[] = [];
  const pendingClientCalls: GeminiGenerateContentPart[] = [];
  const pendingSignatureOnlyParts: GeminiGenerateContentPart[] = [];
  let sawServerToolCall = false;
  let sawClientToolCall = false;
  let turnUsage: GeminiGenerateContentUsageMetadata | undefined;
  let lastResponseId: string | undefined;
  let lastModelVersion: string | undefined;
  let terminalCandidate: GeminiGenerateContentCandidate | undefined;
  let promptFeedback: GeminiGenerateContentResult['promptFeedback'];
  let errorEvent: GeminiGenerateContentErrorResponse | undefined;

  for await (const item of reader) {
    if (!item.ok) {
      return {
        rawModelParts,
        dispatchedSlots,
        pendingClientCalls,
        pendingSignatureOnlyParts,
        sawServerToolCall,
        sawClientToolCall,
        turnUsage,
        lastResponseId,
        lastModelVersion,
        terminalCandidate,
        promptFeedback,
        terminalStatus: { kind: 'stream-error', error: item.error },
      };
    }

    const event = item.value;
    if (isGeminiGenerateContentErrorEvent(event)) {
      errorEvent = event;
      yield item;
      continue;
    }

    if (event.responseId !== undefined) lastResponseId = event.responseId;
    if (event.modelVersion !== undefined) lastModelVersion = event.modelVersion;
    if (event.usageMetadata !== undefined) turnUsage = event.usageMetadata;
    if (event.promptFeedback !== undefined) promptFeedback = event.promptFeedback;

    if (event.promptFeedback !== undefined && isGeminiGenerateContentPromptBlockReason(event.promptFeedback.blockReason)) {
      return {
        rawModelParts,
        dispatchedSlots,
        pendingClientCalls,
        pendingSignatureOnlyParts,
        sawServerToolCall,
        sawClientToolCall,
        turnUsage,
        lastResponseId,
        lastModelVersion,
        terminalCandidate,
        promptFeedback,
        terminalStatus: { kind: 'blocked' },
      };
    }

    const emitParts: GeminiGenerateContentPart[] = [];
    for (const candidate of event.candidates ?? []) {
      const candidateIndex = candidate.index ?? 0;
      if (candidateIndex !== 0) continue;

      for (const part of candidate.content?.parts ?? []) {
        appendGeminiGenerateContentPart(rawModelParts, part);

        if (part.functionCall !== undefined) {
          const dispatcher = dispatchers.get(part.functionCall.name);
          if (dispatcher !== undefined) {
            sawServerToolCall = true;
            const slot = dispatcher({
              call: part.functionCall,
              loopState,
              producerCtx,
            });
            dispatchedSlots.push({
              toolName: part.functionCall.name,
              call: part.functionCall,
              ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
                ? { upstreamThoughtSignature: part.thoughtSignature }
                : {}),
              slot,
            });
          } else {
            sawClientToolCall = true;
            pendingClientCalls.push(part);
          }
          continue;
        }

        if (isSignatureOnlyPart(part)) {
          pendingSignatureOnlyParts.push(part);
          continue;
        }

        emitParts.push(part);
      }

      const { content: _content, ...candidateMeta } = candidate;
      if (Object.keys(candidateMeta).length > 0) {
        terminalCandidate = {
          ...(terminalCandidate ?? { index: 0 }),
          ...candidateMeta,
          index: 0,
        };
      }
    }

    if (emitParts.length > 0) {
      yield ok({
        ...(lastResponseId !== undefined ? { responseId: lastResponseId } : {}),
        ...(lastModelVersion !== undefined ? { modelVersion: lastModelVersion } : {}),
        candidates: [{ index: 0, content: { role: 'model', parts: emitParts } }],
      });
    }
  }

  if (producerCtx.producer.signal.aborted && errorEvent === undefined && !isGeminiGenerateContentTerminalFinishReason(terminalCandidate?.finishReason)) {
    const signal = producerCtx.producer.signal;
    return {
      rawModelParts,
      dispatchedSlots,
      pendingClientCalls,
      pendingSignatureOnlyParts,
      sawServerToolCall,
      sawClientToolCall,
      turnUsage,
      lastResponseId,
      lastModelVersion,
      terminalCandidate,
      promptFeedback,
      terminalStatus: {
        kind: 'stream-error',
        error: signal.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: signal.reason },
      },
    };
  }

  if (errorEvent !== undefined) {
    return {
      rawModelParts,
      dispatchedSlots,
      pendingClientCalls,
      pendingSignatureOnlyParts,
      sawServerToolCall,
      sawClientToolCall,
      turnUsage,
      lastResponseId,
      lastModelVersion,
      terminalCandidate,
      promptFeedback,
      terminalStatus: { kind: 'error', event: errorEvent },
    };
  }

  if (!isGeminiGenerateContentTerminalFinishReason(terminalCandidate?.finishReason)) {
    return {
      rawModelParts,
      dispatchedSlots,
      pendingClientCalls,
      pendingSignatureOnlyParts,
      sawServerToolCall,
      sawClientToolCall,
      turnUsage,
      lastResponseId,
      lastModelVersion,
      terminalCandidate,
      promptFeedback,
      terminalStatus: { kind: 'incomplete-stream' },
    };
  }

  return {
    rawModelParts,
    dispatchedSlots,
    pendingClientCalls,
    pendingSignatureOnlyParts,
    sawServerToolCall,
    sawClientToolCall,
    turnUsage,
    lastResponseId,
    lastModelVersion,
    terminalCandidate,
    promptFeedback,
    terminalStatus: { kind: 'finished' },
  };
};

const abortedStreamErrorFromSignal = (signal: AbortSignal): OperationStreamError =>
  (signal.reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason: signal.reason });

const HOSTED_TOOL_REGISTRATIONS: readonly GeminiHostedToolRegistration[] = [
  googleSearchHostedTool,
  urlContextHostedTool,
];

const prepareHostedToolsRequest = async (
  payload: GeminiGenerateContentPayload<TextValue>,
  model: UpstreamModel,
  scope: Pick<Scope, 'signal'> & { readonly services: GatewayServices },
): Promise<
  | { readonly kind: 'inactive' }
  | { readonly kind: 'error'; readonly error: Err<OperationError<GeminiGenerateContentErrorResponse>> }
  | {
    readonly kind: 'active';
    readonly active: readonly ActiveHostedTool[];
    readonly replayCodec: SidecarCodec;
    readonly payload: GeminiGenerateContentPayload<TextValue>;
    readonly demoteForcedModeAfterFirstTurn: boolean;
    readonly includeServerSideToolInvocations: boolean;
  }
> => {
  const preparedTools: Array<Extract<GeminiHostedToolPrepareResult, { readonly type: 'active' }>> = [];

  for (const register of HOSTED_TOOL_REGISTRATIONS) {
    const result = await register({ payload, model, scope });
    if (result.type === 'inactive') continue;
    if (result.type === 'invalid-request') {
      return {
        kind: 'error',
        error: geminiGenerateContentGatewayError(400, result.message),
      };
    }
    preparedTools.push(result);
  }

  if (preparedTools.length === 0) return { kind: 'inactive' };

  const allocatedNames = new Set<string>();
  const active: ActiveHostedTool[] = [];
  for (const prepared of preparedTools) {
    const toolName = resolveServerToolName(prepared.baseToolName, payload, allocatedNames);
    allocatedNames.add(toolName);
    active.push({ ...prepared, toolName });
  }

  const includeServerSideToolInvocations = payload.toolConfig?.includeServerSideToolInvocations === true;
  const { payload: rewrittenPayload, demoteForcedModeAfterFirstTurn } = rewriteToolsAndConfig(payload, active);
  const replayCodec = sidecarCodecFactoryFor(scope.services.auth).codecFor(SidecarDomain.GeminiGenerateContentHostedToolCall);
  const expandedContents = await expandServerToolHistory(rewrittenPayload.contents ?? [], active, replayCodec);

  return {
    kind: 'active',
    active,
    replayCodec,
    payload: { ...rewrittenPayload, contents: expandedContents },
    demoteForcedModeAfterFirstTurn,
    includeServerSideToolInvocations,
  };
};

export const rewriteGeminiHostedToolsPayload = async (
  payload: GeminiGenerateContentPayload<TextValue>,
  model: UpstreamModel,
  scope: Pick<Scope, 'signal'> & { readonly services: GatewayServices },
): Promise<
  | { readonly ok: true; readonly payload: GeminiGenerateContentPayload<TextValue> }
  | { readonly ok: false; readonly error: Err<OperationError<GeminiGenerateContentErrorResponse>> }
> => {
  const prepared = await prepareHostedToolsRequest(payload, model, scope);
  if (prepared.kind === 'inactive') return { ok: true, payload };
  if (prepared.kind === 'error') return { ok: false, error: prepared.error };
  return { ok: true, payload: prepared.payload };
};

const demoteForcedToolConfig = (
  payload: GeminiGenerateContentPayload<TextValue>,
): GeminiGenerateContentPayload<TextValue> => {
  const fc = payload.toolConfig?.functionCallingConfig;
  if (fc?.mode !== 'ANY') return payload;
  return {
    ...payload,
    toolConfig: {
      ...payload.toolConfig,
      functionCallingConfig: {
        ...fc,
        mode: fc.allowedFunctionNames && fc.allowedFunctionNames.length > 0 ? 'VALIDATED' : 'AUTO',
      },
    },
  };
};

export const runGeminiGenerateContentHostedToolsStage = defineStep({
  name: 'gateway:gemini-generate-content:run-hosted-tools',
  services: service<GatewayServices>(),
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
    provides: {
      payload: required<GeminiGenerateContentPayload<TextValue>>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
    },
    provides: {
      response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
    },
  },
  shortCircuit: {
    response: required<ProtocolOperationResult<'geminiGenerateContent'>>(),
  },
  execute: async (req, scope) => {
    if (req.model.kind !== 'chat') return await scope.next(req);

    const prepared = await prepareHostedToolsRequest(req.payload, req.model, scope);
    if (prepared.kind === 'inactive') return await scope.next(req);
    if (prepared.kind === 'error') {
      return { response: prepared.error };
    }

    const {
      active,
      replayCodec,
      payload: turn1Payload,
      demoteForcedModeAfterFirstTurn,
      includeServerSideToolInvocations,
    } = prepared;
    const turn1Req = { ...req, payload: turn1Payload };

    const hostedActive = active.filter(
      (entry): entry is ActiveHostedTool & { readonly hosted: GeminiHostedToolDispatchSpec } =>
        entry.hosted !== undefined,
    );
    if (hostedActive.length === 0) {
      return await scope.next(turn1Req);
    }

    const dispatchers = new Map<string, GeminiHostedToolDispatchSpec['dispatcher']>();
    for (const entry of hostedActive) {
      dispatchers.set(entry.toolName, entry.hosted.dispatcher);
    }

    const firstRes = await scope.next(turn1Req);
    if (!firstRes.response.ok) return firstRes;

    const { head: firstHead, body: firstStream } = firstRes.response.value;

    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
        const turn1Reader = producer.open(firstStream);
        const activeReaders = new Set<StreamReader<GeminiGenerateContentStreamEvent, OperationStreamError>>([turn1Reader]);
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

        const producerCtx: GeminiHostedToolProducerContext = {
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

        const collectors: GeminiHostedToolCandidateCollector[] = [];
        const collectorByToolName = new Map<string, GeminiHostedToolCandidateCollector>();
        for (const entry of hostedActive) {
          const collector = entry.hosted.createCollector?.();
          if (collector === undefined) continue;
          collectors.push(collector);
          collectorByToolName.set(entry.toolName, collector);
        }
        const loopState: GeminiHostedToolLoopState = { iterationCount: 1 };
        let accumulatedUsage: GeminiGenerateContentUsageMetadata | undefined;
        let currentPayload = turn1Payload;
        let currentReader: StreamReader<GeminiGenerateContentStreamEvent, OperationStreamError> | null = turn1Reader;
        let currentNextCall: Promise<unknown> | null = null;
        let lastResponseId: string | undefined;
        let lastModelVersion: string | undefined;

        const emitTerminalFrame = (
          candidate: GeminiGenerateContentCandidate | undefined,
          promptFeedback?: GeminiGenerateContentResult['promptFeedback'],
        ): Result<GeminiGenerateContentStreamEvent, OperationStreamError> => {
          let mergedCandidate: GeminiGenerateContentCandidate | undefined = candidate === undefined
            ? undefined
            : { ...candidate, index: candidate.index ?? 0 };
          if (mergedCandidate !== undefined) {
            for (const collector of collectors) {
              mergedCandidate = collector.applyToCandidate(mergedCandidate);
            }
          }
          return ok({
            ...(lastResponseId !== undefined ? { responseId: lastResponseId } : {}),
            ...(lastModelVersion !== undefined ? { modelVersion: lastModelVersion } : {}),
            ...(mergedCandidate !== undefined ? { candidates: [mergedCandidate] } : {}),
            ...(promptFeedback !== undefined ? { promptFeedback } : {}),
            ...(accumulatedUsage !== undefined ? { usageMetadata: accumulatedUsage } : {}),
          });
        };

        try {
          while (true) {
            const activeTurnReader = currentReader!;
            let turn: TurnSummary;
            try {
              turn = yield* consumeTurnStreaming({
                reader: activeTurnReader,
                dispatchers,
                loopState,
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

            if (turn.lastResponseId !== undefined) lastResponseId = turn.lastResponseId;
            if (turn.lastModelVersion !== undefined) lastModelVersion = turn.lastModelVersion;
            accumulatedUsage = sumGeminiGenerateContentUsage(accumulatedUsage, turn.turnUsage);

            if (turn.terminalStatus.kind === 'stream-error') {
              const streamErr = turn.terminalStatus.error;
              if (isAbortedOperationStreamError(streamErr) || producer.signal.aborted) {
                yield err(streamErr);
                return;
              }
              yield ok(
                internalGeminiGenerateContentErrorPayload(
                  502,
                  toInternalDebugError(operationStreamErrorToError(streamErr)),
                ),
              );
              return;
            }

            if (producer.signal.aborted) {
              yield err(abortedStreamErrorFromSignal(producer.signal));
              return;
            }

            if (turn.terminalStatus.kind === 'error') {
              return;
            }

            if (turn.terminalStatus.kind === 'blocked') {
              yield emitTerminalFrame(undefined, turn.promptFeedback);
              return;
            }

            if (turn.terminalStatus.kind === 'incomplete-stream') {
              yield ok(
                internalGeminiGenerateContentErrorPayload(
                  502,
                  toInternalDebugError(new Error(GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE)),
                ),
              );
              return;
            }

            if (!turn.sawServerToolCall) {
              if (turn.pendingClientCalls.length > 0 || turn.pendingSignatureOnlyParts.length > 0) {
                yield ok({
                  ...(lastResponseId !== undefined ? { responseId: lastResponseId } : {}),
                  ...(lastModelVersion !== undefined ? { modelVersion: lastModelVersion } : {}),
                  candidates: [{
                    index: 0,
                    content: {
                      role: 'model',
                      parts: [...turn.pendingClientCalls, ...turn.pendingSignatureOnlyParts],
                    },
                  }],
                });
              }
              yield emitTerminalFrame(turn.terminalCandidate);
              return;
            }

            const functionResponseParts: GeminiGenerateContentPart<TextValue>[] = [];
            const serverToolCallParts: GeminiGenerateContentPart[] = [];
            const serverToolResponseParts: GeminiGenerateContentPart[] = [];

            for (const { toolName, call, upstreamThoughtSignature, slot } of turn.dispatchedSlots) {
              const outcome = await slot.run();
              if ('aborted' in outcome) {
                const abortedErr: OperationStreamError = outcome.reason === undefined
                  ? { kind: 'aborted' }
                  : { kind: 'aborted', reason: outcome.reason };
                yield err(abortedErr);
                return;
              }
              if (outcome.metadata !== undefined) {
                collectorByToolName.get(toolName)?.record(outcome.metadata);
              }
              functionResponseParts.push({
                functionResponse: {
                  name: call.name,
                  ...(call.id === undefined ? {} : { id: call.id }),
                  response: outcome.response,
                },
              });

              if (includeServerSideToolInvocations) {
                const encodedReplay = await replayCodec.encode({
                  v: SERVER_TOOL_REPLAY_VERSION,
                  toolType: outcome.toolType,
                  functionCall: call,
                  ...(upstreamThoughtSignature !== undefined ? { upstreamThoughtSignature } : {}),
                  ...(outcome.replayData !== undefined ? { data: outcome.replayData } : {}),
                });
                serverToolCallParts.push({
                  toolCall: {
                    toolType: outcome.toolType,
                    id: slot.id,
                    args: outcome.toolCallArgs,
                  },
                });
                serverToolResponseParts.push({
                  toolResponse: {
                    toolType: outcome.toolType,
                    id: slot.id,
                    ...(outcome.toolResponse !== undefined ? { response: outcome.toolResponse } : {}),
                  },
                  thoughtSignature: encodedReplay,
                });
              }
            }

            // Emit all server `toolCall` parts before their `toolResponse`
            // parts in separate frames, matching Gemini's streaming wire order.
            if (serverToolCallParts.length > 0) {
              yield ok({
                ...(lastResponseId !== undefined ? { responseId: lastResponseId } : {}),
                ...(lastModelVersion !== undefined ? { modelVersion: lastModelVersion } : {}),
                candidates: [{ index: 0, content: { role: 'model', parts: serverToolCallParts } }],
              });
            }
            if (serverToolResponseParts.length > 0) {
              yield ok({
                ...(lastResponseId !== undefined ? { responseId: lastResponseId } : {}),
                ...(lastModelVersion !== undefined ? { modelVersion: lastModelVersion } : {}),
                candidates: [{ index: 0, content: { role: 'model', parts: serverToolResponseParts } }],
              });
            }

            if (turn.sawClientToolCall) {
              if (turn.pendingClientCalls.length > 0 || turn.pendingSignatureOnlyParts.length > 0) {
                yield ok({
                  ...(lastResponseId !== undefined ? { responseId: lastResponseId } : {}),
                  ...(lastModelVersion !== undefined ? { modelVersion: lastModelVersion } : {}),
                  candidates: [{
                    index: 0,
                    content: {
                      role: 'model',
                      parts: [...turn.pendingClientCalls, ...turn.pendingSignatureOnlyParts],
                    },
                  }],
                });
              }
              yield emitTerminalFrame(turn.terminalCandidate);
              return;
            }

            const basePayload = demoteForcedModeAfterFirstTurn
              ? demoteForcedToolConfig(currentPayload)
              : currentPayload;
            const nextPayload: GeminiGenerateContentPayload<TextValue> = {
              ...basePayload,
              contents: [
                ...(basePayload.contents ?? []),
                { role: 'model', parts: turn.rawModelParts as GeminiGenerateContentPart<TextValue>[] },
                { role: 'user', parts: functionResponseParts },
              ],
            };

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
              const nextError = nextRes.response.error;
              releaseCall(nextCall);
              currentNextCall = null;
              if (nextError.kind === 'aborted') {
                yield err(nextError);
                return;
              }
              if (nextError.kind === 'transport') {
                throw nextError.error;
              }
              yield ok(operationErrorToGeminiGenerateContentErrorEvent(nextError));
              return;
            }

            const nextReader = producer.open(nextRes.response.value.body);
            activeReaders.add(nextReader);
            currentReader = nextReader;
          }
        } finally {
          // Cancel active calls before discarding stream readers so upstream
          // I/O observes `signal.aborted` before teardown drains.
          for (const call of activeCalls) {
            producer.cancel(call);
          }
          activeCalls.clear();
          for (const reader of activeReaders) {
            reader.discard();
          }
          activeReaders.clear();
        }
      })(), { moveResources: [firstStream] });

    return {
      ...firstRes,
      response: operationOk(firstHead, wrappedStream),
    };
  },
});
