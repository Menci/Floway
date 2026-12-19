import {
  isAbortedOperationStreamError,
  type GatewayServices,
} from '../../../../common/index.ts';
import {
  sidecarCodecFactoryFor,
  SidecarDomain,
  type ChatTargetApi,
} from '../../../common/index.ts';
import {
  geminiGenerateContentGatewayError,
  operationErrorToGeminiGenerateContentErrorEvent,
} from '../../lib/errors.ts';
import {
  geminiGenerateContentTargetPicker,
  isGeminiOpenAIImageTarget,
} from '../../lib/shape.ts';
import { sumGeminiGenerateContentUsage } from '../../lib/usage.ts';
import { googleSearchHostedTool } from './google-search.ts';
import { urlContextHostedTool } from './url-context.ts';
import { isJsonObject, type TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineStep,
  err,
  ok,
  required,
  service,
  type Err,
  type Result,
  type StageScope,
  type StreamReader,
} from '@floway-dev/pipeline';
import { type GoogleRpcErrorResponse } from '@floway-dev/protocols/common';
import {
  appendGeminiGenerateContentPart,
  GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
  hasGeminiGenerateContentPartData,
  isGeminiGenerateContentErrorEvent,
  isGeminiGenerateContentPromptBlockReason,
  isGeminiGenerateContentTerminalFinishReason,
  type GeminiGenerateContentCandidate,
  type GeminiGenerateContentContent,
  type GeminiGenerateContentFunctionCall,
  type GeminiGenerateContentFunctionDeclaration,
  type GeminiGenerateContentFunctionResponsePart,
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

interface HostedToolLoopState {
  iterationCount: number;
}

export interface HostedToolExecutionResult {
  readonly response: Record<string, unknown>;
  readonly responseParts?: readonly GeminiGenerateContentFunctionResponsePart[];
  readonly toolType: string;
  readonly toolCallArgs: Record<string, unknown>;
  readonly toolResponse: Record<string, unknown>;
  readonly replayData: unknown;
  readonly commitMetadata?: () => void;
}

export type HostedToolExecutionReturn =
  | HostedToolExecutionResult
  | { readonly aborted: true; readonly reason?: unknown };

interface HostedToolSlot {
  readonly id: string;
  readonly run: () => Promise<HostedToolExecutionReturn>;
}

export interface HostedToolHistoryInvocation {
  readonly toolType: string;
  readonly id?: string;
  readonly args?: Record<string, unknown>;
  readonly response?: Record<string, unknown>;
}

export type HostedToolHistoryExpansion = (
  | { readonly callSource: 'replay' }
  | { readonly callSource: 'synthesized'; readonly synthesizedCall: { readonly id?: string; readonly args: Record<string, unknown> } }
) & {
  readonly response: Record<string, unknown>;
  readonly responseParts?: readonly GeminiGenerateContentFunctionResponsePart[];
};

export interface HostedToolDispatchSpec {
  readonly toolKeys: readonly (keyof GeminiGenerateContentToolGroup)[];
  buildFunctionDeclaration(toolName: string): GeminiGenerateContentFunctionDeclaration;
  readonly applyToCandidate: (candidate: GeminiGenerateContentCandidate) => GeminiGenerateContentCandidate;
  readonly dispatcher: (args: {
    readonly call: GeminiGenerateContentFunctionCall;
    readonly loopState: HostedToolLoopState;
    readonly producer: StageScope<GatewayServices>;
  }) => HostedToolSlot;
}

export interface PreparedHostedTool {
  readonly baseToolName: string;
  readonly consumedToolConfigKeys?: readonly (keyof GeminiGenerateContentToolConfig)[];
  readonly expandHistoryInvocation: (
    invocation: HostedToolHistoryInvocation,
    replay?: { readonly data: unknown },
  ) => HostedToolHistoryExpansion | undefined;
  readonly hosted?: HostedToolDispatchSpec;
}

export type HostedToolPrepareResult =
  | { readonly type: 'invalid-request'; readonly message: string }
  | { readonly type: 'ok'; readonly tools: readonly PreparedHostedTool[] };

interface HostedToolPrepareContext {
  readonly payload: GeminiGenerateContentPayload<TextValue>;
  readonly model: UpstreamModel;
  readonly targetApi: ChatTargetApi;
}

export type HostedToolRegistration = (
  context: HostedToolPrepareContext,
) => HostedToolPrepareResult;

type ActiveHostedTool = PreparedHostedTool & {
  readonly toolName: string;
};

interface HostedToolReplayPayload {
  readonly v: 1;
  readonly toolType: string;
  readonly functionCall: GeminiGenerateContentFunctionCall;
  readonly upstreamThoughtSignature?: string;
  readonly data?: unknown;
}

const SERVER_TOOL_REPLAY_VERSION = 1;

const isHostedToolReplayPayload = (value: unknown): value is HostedToolReplayPayload =>
  isJsonObject(value)
  && value.v === SERVER_TOOL_REPLAY_VERSION
  && typeof value.toolType === 'string'
  && isJsonObject(value.functionCall)
  && typeof value.functionCall.name === 'string'
  && (value.upstreamThoughtSignature === undefined || typeof value.upstreamThoughtSignature === 'string');

interface DispatchedSlot {
  readonly call: GeminiGenerateContentFunctionCall;
  readonly upstreamThoughtSignature?: string;
  readonly slot: HostedToolSlot;
}

const abortedStreamError = (reason?: unknown): OperationStreamError =>
  (reason === undefined ? { kind: 'aborted' } : { kind: 'aborted', reason });

const buildFunctionResponsePart = (
  call: { readonly name: string; readonly id?: string },
  response: Record<string, unknown>,
  responseParts?: readonly GeminiGenerateContentFunctionResponsePart[],
): GeminiGenerateContentPart<TextValue> => ({
  functionResponse: {
    name: call.name,
    ...(call.id === undefined ? {} : { id: call.id }),
    response,
    ...(responseParts !== undefined && responseParts.length > 0 ? { parts: [...responseParts] } : {}),
  },
});

const buildModelPartsFrame = (
  parts: readonly GeminiGenerateContentPart[],
  responseId: string | undefined,
  modelVersion: string | undefined,
): Result<GeminiGenerateContentStreamEvent, OperationStreamError> => ok({
  ...(responseId !== undefined ? { responseId } : {}),
  ...(modelVersion !== undefined ? { modelVersion } : {}),
  candidates: [{ index: 0, content: { role: 'model', parts: [...parts] } }],
});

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
): GeminiGenerateContentPayload<TextValue> => {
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
    if (firstReplacedGroupIndex === -1) {
      throw new Error('Hosted server-tool registration did not match any request tool');
    }
    rewrittenGroups.splice(firstReplacedGroupIndex, 0, { functionDeclarations: helperDeclarations });
  }

  let nextToolConfig = payload.toolConfig;
  if (nextToolConfig !== undefined) {
    const {
      functionCallingConfig: rawFcConfig,
      ...rawRestToolConfig
    } = nextToolConfig;
    let nextFcConfig = rawFcConfig;

    if (nextFcConfig !== undefined && helperNames.length > 0) {
      if (nextFcConfig.mode === 'NONE') {
        // `FunctionCallingConfig.Mode.NONE` suppresses client `functionDeclarations` while
        // keeping server-side built-in tools callable. Retain client declarations in `tools`
        // for prompt-prefix caching and restrict callable functions to the shimmed helpers.
        // https://github.com/googleapis/googleapis/blob/bc7e3baa28fbb223fa93782e130260fab8205bfc/google/ai/generativelanguage/v1beta/content.proto#L481-L483
        nextFcConfig = hasClientFunctionDeclarations
          ? { ...nextFcConfig, mode: 'VALIDATED', allowedFunctionNames: [...helperNames] }
          : undefined;
      } else if (nextFcConfig.mode === 'ANY' && !hasClientFunctionDeclarations) {
        nextFcConfig = undefined;
      } else if (nextFcConfig.allowedFunctionNames !== undefined && nextFcConfig.allowedFunctionNames.length > 0) {
        nextFcConfig = {
          ...nextFcConfig,
          allowedFunctionNames: [...new Set([...nextFcConfig.allowedFunctionNames, ...helperNames])],
        };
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
    ...restPayload,
    ...(rewrittenGroups.length > 0 ? { tools: rewrittenGroups } : {}),
    ...(nextToolConfig !== undefined ? { toolConfig: nextToolConfig } : {}),
  };
};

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

    interface DecodedReplayEntry {
      readonly payload: HostedToolReplayPayload;
      used: boolean;
    }

    const decodedByPartIndex = new Map<number, DecodedReplayEntry>();
    await Promise.all(content.parts.map(async (part, index) => {
      if (typeof part.thoughtSignature !== 'string' || part.thoughtSignature === '') return;
      const decoded = await codec.decode(part.thoughtSignature);
      if (decoded === undefined) return;
      if (!isHostedToolReplayPayload(decoded)) {
        throw new TypeError('Invalid hosted-tool replay data');
      }
      decodedByPartIndex.set(index, { payload: decoded, used: false });
    }));

    const replayById = new Map<string, DecodedReplayEntry>();
    const wireResponseById = new Map<string, Record<string, unknown>>();
    const unkeyedReplays: DecodedReplayEntry[] = [];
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
        unkeyedReplays.push(decoded);
      }
    }

    const takeReplay = (
      partIndex: number,
      id: string | undefined,
      toolType: string,
    ): HostedToolReplayPayload | undefined => {
      const direct = decodedByPartIndex.get(partIndex);
      if (direct !== undefined && !direct.used && direct.payload.toolType === toolType) {
        direct.used = true;
        return direct.payload;
      }
      if (id !== undefined) {
        const byId = replayById.get(id);
        if (byId !== undefined && !byId.used && byId.payload.toolType === toolType) {
          byId.used = true;
          return byId.payload;
        }
        return undefined;
      }
      const queued = unkeyedReplays.find(entry => !entry.used && entry.payload.toolType === toolType);
      if (queued !== undefined) {
        queued.used = true;
        return queued.payload;
      }
      return undefined;
    };

    const resolveExpansion = (
      invocation: HostedToolHistoryInvocation,
      replay: HostedToolReplayPayload | undefined,
    ): {
      readonly functionCall: GeminiGenerateContentFunctionCall;
      readonly upstreamThoughtSignature?: string;
      readonly response: Record<string, unknown>;
      readonly responseParts?: readonly GeminiGenerateContentFunctionResponsePart[];
    } | undefined => {
      const toolReplay = replay === undefined ? undefined : { data: replay.data };
      for (const entry of active) {
        const expansion = entry.expandHistoryInvocation(invocation, toolReplay);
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
            ...(expansion.responseParts !== undefined ? { responseParts: expansion.responseParts } : {}),
          };
        }
        return {
          functionCall: {
            name: entry.toolName,
            ...(expansion.synthesizedCall.id === undefined ? {} : { id: expansion.synthesizedCall.id }),
            args: expansion.synthesizedCall.args,
          },
          response: expansion.response,
          ...(expansion.responseParts !== undefined ? { responseParts: expansion.responseParts } : {}),
        };
      }
      return undefined;
    };

    interface ResolvedPendingCall {
      readonly toolType: string;
      readonly functionCall: GeminiGenerateContentFunctionCall;
      readonly response: Record<string, unknown>;
      readonly responseParts?: readonly GeminiGenerateContentFunctionResponsePart[];
      consumed: boolean;
    }

    let pendingModelParts: GeminiGenerateContentPart<TextValue>[] = [];
    const pendingCallsById = new Map<string, ResolvedPendingCall>();
    const pendingUnkeyedCalls: ResolvedPendingCall[] = [];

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
          ...(resolved.responseParts !== undefined ? { responseParts: resolved.responseParts } : {}),
          consumed: false,
        };
        if (part.toolCall.id !== undefined) {
          pendingCallsById.set(part.toolCall.id, pendingEntry);
        } else {
          pendingUnkeyedCalls.push(pendingEntry);
        }
        continue;
      }

      if (part.toolResponse !== undefined) {
        const matchedPending = part.toolResponse.id !== undefined
          ? (() => {
              const candidate = pendingCallsById.get(part.toolResponse.id);
              return candidate !== undefined && !candidate.consumed && candidate.toolType === part.toolResponse.toolType
                ? candidate
                : undefined;
            })()
          : pendingUnkeyedCalls.find(entry => !entry.consumed && entry.toolType === part.toolResponse!.toolType);
        if (matchedPending !== undefined) {
          matchedPending.consumed = true;
          pendingResponses.push(
            buildFunctionResponsePart(matchedPending.functionCall, matchedPending.response, matchedPending.responseParts),
          );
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
        pendingResponses.push(
          buildFunctionResponsePart(resolved.functionCall, resolved.response, resolved.responseParts),
        );
        continue;
      }

      flushResponses();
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
  readonly turnUsage: GeminiGenerateContentUsageMetadata | undefined;
  readonly lastResponseId: string | undefined;
  readonly lastModelVersion: string | undefined;
  readonly terminalCandidate: GeminiGenerateContentCandidate | undefined;
  readonly terminalStatus:
    | { readonly kind: 'finished' }
    | { readonly kind: 'blocked'; readonly promptFeedback: NonNullable<GeminiGenerateContentResult['promptFeedback']> }
    | { readonly kind: 'error' }
    | { readonly kind: 'stream-error'; readonly error: OperationStreamError }
    | { readonly kind: 'incomplete-stream' };
}

const isSignatureOnlyPart = (part: GeminiGenerateContentPart): boolean =>
  !hasGeminiGenerateContentPartData(part) && part.thoughtSignature !== undefined;

// Native Gemini streaming appends an empty `{ text: "" }` placeholder part on
// function-call turns; dropping bare empty text parts from emitted frames
// prevents a ghost empty part from appearing before emitted `toolCall` parts.
const isEmptyTextPlaceholderPart = (part: GeminiGenerateContentPart): boolean =>
  part.text === ''
  && part.thought !== true
  && part.thoughtSignature === undefined
  && Object.keys(part).every(key => key === 'text' || key === 'thought');

const consumeTurnStreaming = async function* (args: {
  readonly reader: StreamReader<GeminiGenerateContentStreamEvent, OperationStreamError>;
  readonly dispatchers: ReadonlyMap<string, HostedToolDispatchSpec['dispatcher']>;
  readonly loopState: HostedToolLoopState;
  readonly producer: StageScope<GatewayServices>;
}): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>, TurnSummary> {
  const { reader, dispatchers, loopState, producer } = args;
  const rawModelParts: GeminiGenerateContentPart[] = [];
  const dispatchedSlots: DispatchedSlot[] = [];
  const pendingClientCalls: GeminiGenerateContentPart[] = [];
  const pendingSignatureOnlyParts: GeminiGenerateContentPart[] = [];
  let turnUsage: GeminiGenerateContentUsageMetadata | undefined;
  let lastResponseId: string | undefined;
  let lastModelVersion: string | undefined;
  let terminalCandidate: GeminiGenerateContentCandidate | undefined;
  let sawErrorEvent = false;

  const finish = (terminalStatus: TurnSummary['terminalStatus']): TurnSummary => ({
    rawModelParts,
    dispatchedSlots,
    pendingClientCalls,
    pendingSignatureOnlyParts,
    turnUsage,
    lastResponseId,
    lastModelVersion,
    terminalCandidate,
    terminalStatus,
  });

  for await (const item of reader) {
    if (!item.ok) {
      return finish({ kind: 'stream-error', error: item.error });
    }

    const event = item.value;
    if (isGeminiGenerateContentErrorEvent(event)) {
      sawErrorEvent = true;
      yield item;
      continue;
    }

    if (event.responseId !== undefined) lastResponseId = event.responseId;
    if (event.modelVersion !== undefined) lastModelVersion = event.modelVersion;
    if (event.usageMetadata !== undefined) turnUsage = event.usageMetadata;

    if (event.promptFeedback !== undefined && isGeminiGenerateContentPromptBlockReason(event.promptFeedback.blockReason)) {
      return finish({ kind: 'blocked', promptFeedback: event.promptFeedback });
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
            const slot = dispatcher({
              call: part.functionCall,
              loopState,
              producer,
            });
            dispatchedSlots.push({
              call: part.functionCall,
              ...(typeof part.thoughtSignature === 'string' && part.thoughtSignature.length > 0
                ? { upstreamThoughtSignature: part.thoughtSignature }
                : {}),
              slot,
            });
          } else {
            pendingClientCalls.push(part);
          }
          continue;
        }

        if (isSignatureOnlyPart(part)) {
          pendingSignatureOnlyParts.push(part);
          continue;
        }

        if (isEmptyTextPlaceholderPart(part)) {
          continue;
        }

        emitParts.push(part);
      }

      const { content: _content, ...candidateMeta } = candidate;
      if (Object.keys(candidateMeta).length > 0) {
        terminalCandidate = {
          ...terminalCandidate,
          ...candidateMeta,
          index: 0,
        };
      }
    }

    if (emitParts.length > 0) {
      yield buildModelPartsFrame(emitParts, lastResponseId, lastModelVersion);
    }
  }

  if (sawErrorEvent) {
    return finish({ kind: 'error' });
  }

  if (!isGeminiGenerateContentTerminalFinishReason(terminalCandidate?.finishReason)) {
    return finish({ kind: 'incomplete-stream' });
  }

  return finish({ kind: 'finished' });
};

const HOSTED_TOOL_REGISTRATIONS: readonly HostedToolRegistration[] = [
  googleSearchHostedTool,
  urlContextHostedTool,
];

const prepareHostedToolsRequest = async (
  payload: GeminiGenerateContentPayload<TextValue>,
  model: UpstreamModel,
  targetApi: ChatTargetApi,
  services: GatewayServices,
): Promise<
  | { readonly kind: 'inactive' }
  | { readonly kind: 'error'; readonly error: Err<OperationError<GoogleRpcErrorResponse>> }
  | {
    readonly kind: 'active';
    readonly active: readonly ActiveHostedTool[];
    readonly replayCodec: SidecarCodec;
    readonly payload: GeminiGenerateContentPayload<TextValue>;
    readonly includeServerSideToolInvocations: boolean;
  }
> => {
  const preparedTools: PreparedHostedTool[] = [];

  for (const register of HOSTED_TOOL_REGISTRATIONS) {
    const result = register({ payload, model, targetApi });
    if (result.type === 'invalid-request') {
      return {
        kind: 'error',
        error: geminiGenerateContentGatewayError(400, result.message),
      };
    }
    preparedTools.push(...result.tools);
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
  const rewrittenPayload = rewriteToolsAndConfig(payload, active);
  const replayCodec = sidecarCodecFactoryFor(services.auth).codecFor(SidecarDomain.GeminiGenerateContentHostedToolCall);
  const expandedContents = await expandServerToolHistory(rewrittenPayload.contents ?? [], active, replayCodec);

  return {
    kind: 'active',
    active,
    replayCodec,
    payload: { ...rewrittenPayload, contents: expandedContents },
    includeServerSideToolInvocations,
  };
};

export const rewriteGeminiGenerateContentHostedToolsPayload = async (
  payload: GeminiGenerateContentPayload<TextValue>,
  model: UpstreamModel,
  targetApi: ChatTargetApi,
  services: GatewayServices,
): Promise<Result<GeminiGenerateContentPayload<TextValue>, OperationError<GoogleRpcErrorResponse>>> => {
  const prepared = await prepareHostedToolsRequest(payload, model, targetApi, services);
  if (prepared.kind === 'inactive') return ok(payload);
  if (prepared.kind === 'error') return prepared.error;
  return ok(prepared.payload);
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
    const targetApi = geminiGenerateContentTargetPicker.pick(req.model, req.payload);
    if (isGeminiOpenAIImageTarget(targetApi)) return await scope.next(req);

    const prepared = await prepareHostedToolsRequest(req.payload, req.model, targetApi, scope.services);
    if (prepared.kind === 'inactive') return await scope.next(req);
    if (prepared.kind === 'error') {
      return { response: prepared.error };
    }

    const {
      active,
      replayCodec,
      payload: turn1Payload,
      includeServerSideToolInvocations,
    } = prepared;
    const { payload: _origPayload, ...nextReqBase } = req;
    const turn1Req = { ...nextReqBase, payload: turn1Payload };

    const hostedActive = active.filter(
      (entry): entry is ActiveHostedTool & { readonly hosted: HostedToolDispatchSpec } =>
        entry.hosted !== undefined,
    );
    if (hostedActive.length === 0) {
      return await scope.next(turn1Req);
    }

    const dispatchers = new Map<string, HostedToolDispatchSpec['dispatcher']>();
    const candidateAppliers: Array<HostedToolDispatchSpec['applyToCandidate']> = [];
    for (const entry of hostedActive) {
      dispatchers.set(entry.toolName, entry.hosted.dispatcher);
      candidateAppliers.push(entry.hosted.applyToCandidate);
    }

    const firstRes = await scope.next(turn1Req);
    if (!firstRes.response.ok) return firstRes;

    const { head: firstHead, body: firstStream } = firstRes.response.value;

    const wrappedStream = createStream(scope, producer =>
      (async function* (): AsyncGenerator<Result<GeminiGenerateContentStreamEvent, OperationStreamError>> {
        let activeTurnReader = producer.open(firstStream);
        let currentNextCall: Promise<unknown> | null = null;
        const cancelNextCall = (): void => {
          if (currentNextCall === null) return;
          producer.cancel(currentNextCall);
          currentNextCall = null;
        };

        const loopState: HostedToolLoopState = { iterationCount: 1 };
        let accumulatedUsage: GeminiGenerateContentUsageMetadata | undefined;
        let currentPayload = turn1Payload;
        let lastResponseId: string | undefined;
        let lastModelVersion: string | undefined;

        const buildTerminalFrame = (
          candidate: GeminiGenerateContentCandidate | undefined,
          promptFeedback?: GeminiGenerateContentResult['promptFeedback'],
        ): Result<GeminiGenerateContentStreamEvent, OperationStreamError> => {
          let mergedCandidate = candidate;
          if (mergedCandidate !== undefined) {
            for (const applyToCandidate of candidateAppliers) {
              mergedCandidate = applyToCandidate(mergedCandidate);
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
            let turn: TurnSummary;
            try {
              turn = yield* consumeTurnStreaming({
                reader: activeTurnReader,
                dispatchers,
                loopState,
                producer,
              });
            } finally {
              // Cancel the active downstream call before discarding the stream reader
              // so upstream I/O observes `signal.aborted` before teardown drains.
              cancelNextCall();
              activeTurnReader.discard();
            }

            if (turn.lastResponseId !== undefined) lastResponseId = turn.lastResponseId;
            if (turn.lastModelVersion !== undefined) lastModelVersion = turn.lastModelVersion;
            accumulatedUsage = sumGeminiGenerateContentUsage(accumulatedUsage, turn.turnUsage);

            if (turn.terminalStatus.kind === 'stream-error') {
              const streamErr = turn.terminalStatus.error;
              yield err(
                isAbortedOperationStreamError(streamErr)
                  ? streamErr
                  : producer.signal.aborted
                    ? abortedStreamError(producer.signal.reason)
                    : streamErr,
              );
              return;
            }

            if (producer.signal.aborted) {
              yield err(abortedStreamError(producer.signal.reason));
              return;
            }

            if (turn.terminalStatus.kind === 'error') {
              return;
            }

            if (turn.terminalStatus.kind === 'blocked') {
              yield buildTerminalFrame(undefined, turn.terminalStatus.promptFeedback);
              return;
            }

            if (turn.terminalStatus.kind === 'incomplete-stream') {
              yield err({
                kind: 'incomplete',
                message: GEMINI_GENERATE_CONTENT_MISSING_TERMINAL_MESSAGE,
              });
              return;
            }

            const functionResponseParts: GeminiGenerateContentPart<TextValue>[] = [];
            const serverToolCallParts: GeminiGenerateContentPart[] = [];
            const serverToolResponseParts: GeminiGenerateContentPart[] = [];

            for (const { call, upstreamThoughtSignature, slot } of turn.dispatchedSlots) {
              const outcome = await slot.run();
              if ('aborted' in outcome) {
                yield err(abortedStreamError(outcome.reason));
                return;
              }
              outcome.commitMetadata?.();
              functionResponseParts.push(
                buildFunctionResponsePart(call, outcome.response, outcome.responseParts),
              );

              // Vertex AI / Gemini API returns server-side `toolCall` and `toolResponse` parts
              // (with replay state in `thoughtSignature`) when `includeServerSideToolInvocations`
              // is enabled, and clients pass both back on subsequent turns.
              // https://github.com/googleapis/js-genai/blob/904d7ab12c42df6fd841e3b44f8ad0c63e828449/src/types.ts#L2111-L2131
              // https://github.com/googleapis/js-genai/blob/904d7ab12c42df6fd841e3b44f8ad0c63e828449/src/types.ts#L3315-L3322
              if (includeServerSideToolInvocations) {
                const encodedReplay = await replayCodec.encode({
                  v: SERVER_TOOL_REPLAY_VERSION,
                  toolType: outcome.toolType,
                  functionCall: call,
                  ...(upstreamThoughtSignature !== undefined ? { upstreamThoughtSignature } : {}),
                  data: outcome.replayData,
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
                    response: outcome.toolResponse,
                  },
                  thoughtSignature: encodedReplay,
                });
              }
            }

            // Emit all server `toolCall` parts before their `toolResponse`
            // parts in separate frames, matching Gemini's streaming wire order.
            if (serverToolCallParts.length > 0) {
              yield buildModelPartsFrame(serverToolCallParts, lastResponseId, lastModelVersion);
            }
            if (serverToolResponseParts.length > 0) {
              yield buildModelPartsFrame(serverToolResponseParts, lastResponseId, lastModelVersion);
            }

            if (turn.dispatchedSlots.length === 0 || turn.pendingClientCalls.length > 0) {
              const trailingParts = [...turn.pendingClientCalls, ...turn.pendingSignatureOnlyParts];
              if (trailingParts.length > 0) {
                yield buildModelPartsFrame(trailingParts, lastResponseId, lastModelVersion);
              }
              yield buildTerminalFrame(turn.terminalCandidate);
              return;
            }

            const basePayload = demoteForcedToolConfig(currentPayload);
            const nextPayload: GeminiGenerateContentPayload<TextValue> = {
              ...basePayload,
              contents: [
                ...basePayload.contents,
                { role: 'model', parts: turn.rawModelParts as GeminiGenerateContentPart<TextValue>[] },
                { role: 'user', parts: functionResponseParts },
              ],
            };

            currentPayload = nextPayload;
            loopState.iterationCount += 1;

            if (producer.signal.aborted) {
              yield err(abortedStreamError(producer.signal.reason));
              return;
            }

            const nextCall = producer.next({ ...nextReqBase, payload: nextPayload });
            currentNextCall = nextCall;
            const nextRes = await nextCall;

            if (producer.signal.aborted) {
              cancelNextCall();
              yield err(abortedStreamError(producer.signal.reason));
              return;
            }

            if (!nextRes.response.ok) {
              const nextError = nextRes.response.error;
              cancelNextCall();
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

            activeTurnReader = producer.open(nextRes.response.value.body);
          }
        } finally {
          cancelNextCall();
        }
      })(), { moveResources: [firstStream] });

    return {
      ...firstRes,
      response: operationOk(firstHead, wrappedStream),
    };
  },
});
