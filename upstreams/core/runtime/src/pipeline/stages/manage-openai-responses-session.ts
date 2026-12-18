import {
  WebSocketHandshakeRejectedError,
  WebSocketStaleConnectionError,
  type UpstreamWebSocketService,
} from '../../outbound-websocket.ts';
import type {
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from '../../responses-session.ts';
import { operationOk } from '../error.ts';
import {
  advanceUpstreamResponsesPrefixStateMany,
  classifyOpenAIResponsesPreviousResponseMismatch,
  computeOpenAIResponsesRequestPropsHash,
  computeUpstreamResponsesExpiresAt,
  computeUpstreamResponsesPrefixSeed,
  createUpstreamResponsesPrefixState,
  extractOpenAIResponsesErrorCode,
  finalizeUpstreamResponsesPrefixHash,
  findLastCompactionIndex,
  openAIResponsesWebSocketConnectionKey,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
  type UpstreamResponsesPrefixCandidate,
  type UpstreamResponsesPrefixScan,
  type UpstreamResponsesPrefixState,
} from '../lib/openai-responses-session.ts';
import type {
  OpenAIResponsesAction,
  OperationStreamError,
  ProtocolOperationError,
} from '../ops.ts';
import type { ProtocolOperationResult, UpstreamServices } from '../space.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineBranch,
  defineStep,
  required,
  service,
  type PickTypedSpec,
  type StageScope,
  type Stream,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import {
  createOpenAIResponsesEventAccumulator,
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type IncrementalByteHasher,
  type IncrementalHashCheckpoint,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream-shared';

// Temporary cooldown after a non-401, non-429 WebSocket upgrade rejection
// (matching official Codex's 5-minute HTTP fallback cooldown).
// https://github.com/openai/codex/blob/bdf9511ddee7a8c9eeaa70f4510b1773ad9f33bd/codex-rs/core/src/client.rs#L194
const WS_HANDSHAKE_FALLBACK_COOLDOWN_MS = 5 * 60 * 1000;

export interface ManageOpenAIResponsesSessionOptions {
  readonly name: string;
  readonly resolveRetentionSeconds: (upstream: UpstreamSnapshot, model: UpstreamModel) => number;
  readonly resolveScopeKey: (upstream: UpstreamSnapshot) => string;
}

export type ManageOpenAIResponsesSessionBranchInput<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> = {
  readonly upstream: UpstreamSnapshot;
  readonly model: UpstreamModel;
} & PickTypedSpec<ExtraNeeds>;

export interface ManageOpenAIResponsesSessionBranchOptions<
  ExtraNeeds extends TypedKeySpec = Record<never, never>,
> {
  readonly name: string;
  readonly needs?: ExtraNeeds;
  readonly resolveRetentionSeconds: (upstream: UpstreamSnapshot, model: UpstreamModel) => number;
  readonly resolveScopeKey: (input: ManageOpenAIResponsesSessionBranchInput<ExtraNeeds>) => string;
  readonly resolveWebSocketEnabled: (upstream: UpstreamSnapshot, model: UpstreamModel) => boolean;
  /**
   * Whether the upstream may store responses durably on WebSocket turns.
   * Defaults to `retentionSeconds > 0 && payload.store !== false`.
   * Providers with mandatory `store: false` (e.g. ChatGPT) return `false`.
   */
  readonly resolveWebSocketDurable?: (
    upstream: UpstreamSnapshot,
    model: UpstreamModel,
    payload: CanonicalOpenAIResponsesPayload<TextValue>,
  ) => boolean;
}

interface UpstreamSessionPrefixWriteContext {
  readonly upstreamId: string;
  readonly scopeKey: string;
  readonly upstreamModelId: string;
  readonly seed: IncrementalHashCheckpoint;
  readonly afterInputState: UpstreamResponsesPrefixState;
  readonly inputLength: number;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
  readonly retentionSeconds: number;
}

// Connection-local L1 cache entry stored inside the opaque `UpstreamServices.ws`
// state slot. Tracks both `store: false` and `store: true` turns on the live
// WebSocket connection so consecutive turns reuse the upstream connection cache
// with zero DB RTT.
interface OpenAIResponsesWebSocketLocalRecord {
  readonly scopeKey: string;
  readonly upstreamModelId: string;
  readonly requestPropsHash: string;
  readonly prefixHash: string;
  readonly prefixLength: number;
  readonly responseId: string;
  readonly durable: boolean;
}

const isOpenAIResponsesWebSocketLocalRecord = (
  value: unknown,
): value is OpenAIResponsesWebSocketLocalRecord =>
  typeof value === 'object'
  && value !== null
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).scopeKey === 'string'
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).upstreamModelId === 'string'
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).requestPropsHash === 'string'
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).prefixHash === 'string'
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).prefixLength === 'number'
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).responseId === 'string'
  && typeof (value as OpenAIResponsesWebSocketLocalRecord).durable === 'boolean';

interface UpstreamSessionLocalWriteTarget {
  readonly ws: UpstreamWebSocketService;
  readonly connectionKey: string;
  readonly generation: number;
  readonly requestPropsHash: string;
  readonly allowDurableFlag: boolean;
}

interface UpstreamSessionDurableWriteTarget {
  readonly session: UpstreamResponsesSessionStore;
}

interface CompletedPrefixChain {
  readonly prefixHash: string;
  readonly prefixLength: number;
  readonly parentPrefixHash: string | null;
  readonly responseId: string;
}

const hasExternalStateReference = (payload: CanonicalOpenAIResponsesPayload<TextValue>): boolean =>
  payload.previous_response_id != null || payload.conversation != null || payload.prompt != null;

const isRetainedCompactionPrefixItem = (item: CanonicalOpenAIResponsesInputItem<TextValue>): boolean =>
  item.type === 'reasoning'
  || (item.type === 'message' && item.role === 'user')
  || isOpenAIResponsesCompactionItem(item);

const buildCompletedPrefixChain = (
  prefixHasher: IncrementalByteHasher,
  write: UpstreamSessionPrefixWriteContext,
  response: OpenAIResponsesResultEx,
): CompletedPrefixChain | null => {
  // Rely on the request-side `payload.truncation !== 'auto'` guard rather than
  // `response.truncation`: some upstreams such as LM Studio unconditionally
  // echo `truncation: 'auto'` on every response even when not requested.
  if (typeof response.id !== 'string' || response.id.length === 0) {
    return null;
  }
  const outputItems = outputItemsToReplayableInputItems(response.output);
  if (
    outputItems === null
    || outputItems.length === 0
    || !isOpenAIResponsesOutputBoundaryItem(outputItems.at(-1)!)
    || !outputItems.some(item => item.type !== 'reasoning')
  ) {
    return null;
  }

  const lastCompactionIndex = findLastCompactionIndex(outputItems);
  let prefixHash: string;
  let prefixLength: number;
  let parentPrefixHash: string | null;
  if (lastCompactionIndex >= 0) {
    // Persist a compaction root only when preceding items are retained
    // user/compaction items (or skipped reasoning), hashing all of `outputItems`.
    if (!outputItems.slice(0, lastCompactionIndex).every(isRetainedCompactionPrefixItem)) {
      return null;
    }
    prefixHash = finalizeUpstreamResponsesPrefixHash(
      prefixHasher,
      advanceUpstreamResponsesPrefixStateMany(
        prefixHasher,
        createUpstreamResponsesPrefixState(write.seed),
        outputItems,
      ),
    );
    prefixLength = outputItems.length;
    parentPrefixHash = null;
  } else {
    // `compaction_trigger` is ephemeral and never replayed by clients, so
    // persisting a turn that did not compact would create an unmatchable row.
    if (write.inputHasCompactionTrigger) return null;
    prefixHash = finalizeUpstreamResponsesPrefixHash(
      prefixHasher,
      advanceUpstreamResponsesPrefixStateMany(prefixHasher, write.afterInputState, outputItems),
    );
    prefixLength = write.inputLength + outputItems.length;
    parentPrefixHash = write.parentPrefixHash;
  }

  return { prefixHash, prefixLength, parentPrefixHash, responseId: response.id };
};

// Gracefully interrupted turns (`response.incomplete` with `reason: 'interrupted'`)
// remain cached in the live WebSocket connection's L1 slot even when zero items
// or only reasoning items finished before the interrupt.
const buildInterruptedLocalPrefixChain = (
  prefixHasher: IncrementalByteHasher,
  write: UpstreamSessionPrefixWriteContext,
  response: OpenAIResponsesResultEx,
): CompletedPrefixChain | null => {
  if (typeof response.id !== 'string' || response.id.length === 0) return null;
  if (write.inputHasCompactionTrigger) return null;
  const outputItems = outputItemsToReplayableInputItems(response.output);
  if (outputItems === null) return null;
  if (findLastCompactionIndex(outputItems) >= 0) return null;

  const prefixHash = finalizeUpstreamResponsesPrefixHash(
    prefixHasher,
    advanceUpstreamResponsesPrefixStateMany(prefixHasher, write.afterInputState, outputItems),
  );
  return {
    prefixHash,
    prefixLength: write.inputLength + outputItems.length,
    parentPrefixHash: write.parentPrefixHash,
    responseId: response.id,
  };
};

const buildDurableRecord = (
  chain: CompletedPrefixChain,
  write: UpstreamSessionPrefixWriteContext,
  response: OpenAIResponsesResultEx,
  nowMs: number,
): UpstreamResponsesSessionRecord | null => {
  if (response.store === false || write.retentionSeconds <= 0) return null;
  return {
    upstreamId: write.upstreamId,
    prefixHash: chain.prefixHash,
    responseId: chain.responseId,
    parentPrefixHash: chain.parentPrefixHash,
    expiresAt: computeUpstreamResponsesExpiresAt(nowMs, write.retentionSeconds),
  };
};

// Module-level wrapper keeps `createStream` isolated from `execute`'s
// lexical scope so `req.payload` stays eligible for GC once the stage returns.
const wrapUpstreamSessionStream = (
  scope: StageScope<UpstreamServices>,
  body: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  prefixHasher: IncrementalByteHasher,
  writeContext: UpstreamSessionPrefixWriteContext,
  durableTarget: UpstreamSessionDurableWriteTarget | null,
  localTarget: UpstreamSessionLocalWriteTarget | null,
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> =>
  createStream(scope, producer => (async function* () {
    const reader = producer.open(body);
    const accumulator = createOpenAIResponsesEventAccumulator();
    let persisted = false;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        accumulator.accept(item.value);
        if (!persisted && item.value.type === 'response.completed') {
          persisted = true;
          const outcome = accumulator.outcome();
          if (outcome.kind === 'response' && outcome.event.type === 'response.completed') {
            const chain = buildCompletedPrefixChain(prefixHasher, writeContext, outcome.response);
            if (chain !== null) {
              if (localTarget !== null) {
                const localRecord: OpenAIResponsesWebSocketLocalRecord = {
                  scopeKey: writeContext.scopeKey,
                  upstreamModelId: writeContext.upstreamModelId,
                  requestPropsHash: localTarget.requestPropsHash,
                  prefixHash: chain.prefixHash,
                  prefixLength: chain.prefixLength,
                  responseId: chain.responseId,
                  durable: localTarget.allowDurableFlag && outcome.response.store !== false,
                };
                localTarget.ws.setState(localTarget.generation, localRecord);
              }
              if (durableTarget !== null) {
                const record = buildDurableRecord(chain, writeContext, outcome.response, Date.now());
                if (record !== null) {
                  await durableTarget.session.upsert(record);
                }
              }
            } else if (localTarget !== null) {
              localTarget.ws.clearState(localTarget.connectionKey);
            }
          }
        } else if (!persisted && item.value.type === 'response.incomplete') {
          persisted = true;
          if (localTarget !== null) {
            const outcome = accumulator.outcome();
            const interruptedChain = outcome.kind === 'response'
              && outcome.event.type === 'response.incomplete'
              && outcome.response.incomplete_details?.reason === 'interrupted'
              ? buildInterruptedLocalPrefixChain(prefixHasher, writeContext, outcome.response)
              : null;
            if (interruptedChain !== null) {
              const localRecord: OpenAIResponsesWebSocketLocalRecord = {
                scopeKey: writeContext.scopeKey,
                upstreamModelId: writeContext.upstreamModelId,
                requestPropsHash: localTarget.requestPropsHash,
                prefixHash: interruptedChain.prefixHash,
                prefixLength: interruptedChain.prefixLength,
                responseId: interruptedChain.responseId,
                durable: false,
              };
              localTarget.ws.setState(localTarget.generation, localRecord);
            } else {
              localTarget.ws.clearState(localTarget.connectionKey);
            }
          }
        } else if (!persisted && (item.value.type === 'response.failed' || item.value.type === 'error')) {
          persisted = true;
          localTarget?.ws.clearState(localTarget.connectionKey);
        }
        yield item;
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [body] });

interface ContinuationCandidate {
  readonly hit: UpstreamResponsesPrefixCandidate;
  readonly responseId: string;
  readonly prefixHash: string;
  readonly durable: boolean;
}

type WsAttemptFailureClass =
  | { readonly kind: 'abort' }
  | { readonly kind: 'rate_limit' }
  | { readonly kind: 'client_4xx' }
  | { readonly kind: 'previous_response_mismatch'; readonly mismatch: 'not_found' | 'unsupported' }
  | { readonly kind: 'connection_limit' }
  | { readonly kind: 'stale_connection' }
  | { readonly kind: 'handshake_rejected' }
  | { readonly kind: 'message_too_large' }
  | { readonly kind: 'server_5xx' }
  | { readonly kind: 'ws_transport_fallback' };

const classifyWsAttemptError = (
  error: ProtocolOperationError<'openaiResponses'>,
  usedContinuation: ContinuationCandidate | null,
): WsAttemptFailureClass => {
  if (error.kind === 'aborted') return { kind: 'abort' };
  if (error.kind === 'transport') {
    if (error.error instanceof WebSocketHandshakeRejectedError) {
      return { kind: 'handshake_rejected' };
    }
    if (error.error instanceof WebSocketStaleConnectionError) {
      return { kind: 'stale_connection' };
    }
    return { kind: 'ws_transport_fallback' };
  }

  const status = error.head.status;
  const code = extractOpenAIResponsesErrorCode(error);
  if (code === 'websocket_connection_limit_reached') {
    return { kind: 'connection_limit' };
  }
  if (code === 'websocket_message_too_large') {
    return { kind: 'message_too_large' };
  }
  if (status === 429) {
    return { kind: 'rate_limit' };
  }
  if (usedContinuation !== null) {
    const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(error);
    if (mismatch !== 'none') {
      return { kind: 'previous_response_mismatch', mismatch };
    }
  }
  if (status >= 500) {
    return { kind: 'server_5xx' };
  }
  return { kind: 'client_4xx' };
};

const isHttpRetryableStatusOnStateful = (
  error: ProtocolOperationError<'openaiResponses'>,
): boolean => (error.kind === 'protocol' || error.kind === 'raw') && error.head.status >= 500;

const sliceDeltaPayload = (
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
  continuation: ContinuationCandidate,
): CanonicalOpenAIResponsesPayload<TextValue> => ({
  ...payload,
  previous_response_id: continuation.responseId,
  input: payload.input.slice(continuation.hit.splitIndex),
});

// Maintains upstream OpenAI Responses prefix chains (`previous_response_id`)
// inside an HTTP-only upstream's `openaiResponses` pipeline.
export const createManageOpenAIResponsesSessionStage = (
  options: ManageOpenAIResponsesSessionOptions,
) =>
  defineStep({
    name: options.name,
    services: service<UpstreamServices>(),
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        action: required<OpenAIResponsesAction>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
      provides: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
    },
    execute: async (req, scope) => {
      if (req.action !== 'generate') {
        return await scope.next(req);
      }

      const session = scope.services.responsesSession;
      if (session === undefined) {
        return await scope.next(req);
      }

      const retentionSeconds = options.resolveRetentionSeconds(req.upstream, req.model);
      if (retentionSeconds <= 0) {
        return await scope.next(req);
      }

      const scopeKey = options.resolveScopeKey(req.upstream);
      const externalState = hasExternalStateReference(req.payload);
      const canRead = !externalState && req.payload.input.length > 0;

      let seed: IncrementalHashCheckpoint | null = null;
      let scan: UpstreamResponsesPrefixScan | null = null;
      let matchedHit: UpstreamResponsesPrefixCandidate | null = null;
      let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
      let suppressWrite = false;

      if (canRead) {
        const prefixHasher = session.prefixHasher;
        seed = computeUpstreamResponsesPrefixSeed(
          prefixHasher,
          scopeKey,
          req.model.upstreamModelId,
        );
        scan = scanOpenAIResponsesPrefixCandidates(prefixHasher, seed, req.payload.input);
        if (scan.candidatesDesc.length > 0) {
          const match = await session.lookupLongestPrefix(
            req.upstream.id,
            scan.candidatesDesc.map(candidate => candidate.prefixHash),
            Date.now(),
          );
          if (match !== null) {
            const hit = scan.candidatesDesc.find(candidate => candidate.prefixHash === match.prefixHash);
            if (hit === undefined) {
              throw new Error(`Upstream responses session store returned unmatched prefixHash "${match.prefixHash}"`);
            }
            const deltaReq = {
              ...req,
              payload: {
                ...req.payload,
                previous_response_id: match.responseId,
                input: req.payload.input.slice(hit.splitIndex),
              },
            };
            const attempt1Call = scope.next(deltaReq);
            const attempt1Res = await attempt1Call;
            if (!attempt1Res.response.ok) {
              const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(attempt1Res.response.error);
              if (mismatch !== 'none') {
                if (mismatch === 'unsupported') suppressWrite = true;
                scope.cancel(attempt1Call);
                await session.deleteAncestors(req.upstream.id, match.prefixHash);
              } else {
                finalRes = attempt1Res;
              }
            } else {
              finalRes = attempt1Res;
              matchedHit = hit;
            }
          }
        }
      }

      finalRes ??= await scope.next(req);
      if (!finalRes.response.ok) {
        return finalRes;
      }

      const shouldWrite = !suppressWrite
        && req.payload.store !== false
        && !externalState
        && req.payload.truncation !== 'auto'
        && req.payload.background !== true;

      if (!shouldWrite) {
        return finalRes;
      }

      const prefixHasher = session.prefixHasher;
      seed ??= computeUpstreamResponsesPrefixSeed(
        prefixHasher,
        scopeKey,
        req.model.upstreamModelId,
      );
      const afterInputState = scan !== null
        ? advanceUpstreamResponsesPrefixStateMany(
            prefixHasher,
            scan.stateAtHashedThrough,
            req.payload.input.slice(scan.hashedThroughIndex),
          )
        : advanceUpstreamResponsesPrefixStateMany(
            prefixHasher,
            createUpstreamResponsesPrefixState(seed),
            req.payload.input,
          );
      const writeContext: UpstreamSessionPrefixWriteContext = {
        upstreamId: req.upstream.id,
        scopeKey,
        upstreamModelId: req.model.upstreamModelId,
        seed,
        afterInputState,
        inputLength: req.payload.input.length,
        parentPrefixHash: matchedHit?.prefixHash ?? null,
        inputHasCompactionTrigger: req.payload.input.some(item => item.type === 'compaction_trigger'),
        retentionSeconds,
      };

      const { head, body } = finalRes.response.value;
      return {
        ...finalRes,
        response: operationOk(
          head,
          wrapUpstreamSessionStream(scope, body, prefixHasher, writeContext, { session }, null),
        ),
      };
    },
  });

// Symmetric WebSocket + HTTP OpenAI Responses session branch.
//
// Coordinates two-tier continuation state:
// - L1 (`services.ws` connection-local record): covers both `store: false`
//   and `store: true` turns on the active outbound WebSocket with zero DB RTT.
// - L2 (`responsesSession` durable store): covers durable turns when
//   `retentionSeconds > 0`, enabling seamless HTTP `store: true` <-> WebSocket
//   chaining and fresh-WS / HTTP-stateful recovery.
//
// Fallback ladder on WebSocket ingress:
//   1. Reuse existing WS (L1 -> L2 -> full)
//      - Healthy-WS `previous_response_not_found`: evict L1 (+ L2 ancestors if
//        durable) and retry stateless on the healthy WS before considering HTTP.
//      - `429` or non-mismatch client `4xx`: evict L1 (if continuation) and
//        return immediately to failover without retrying HTTP on this upstream.
//   2. Fresh WS (`websocket_connection_limit_reached` or stale reused socket):
//      discard socket and reconnect with durable L2 (if available) or full.
//   3. Stateful HTTP (non-401/429 handshake rejection, pre-send transport error,
//      `websocket_message_too_large`, or WS `5xx`), when a non-invalidated
//      durable L2 record exists. `429` returns immediately to failover.
//   4. Stateless HTTP (when Path 3 fails with `previous_response_not_found` or
//      `5xx`, or when no durable L2 exists).
export const createManageOpenAIResponsesSessionBranch = <
  const ExtraNeeds extends TypedKeySpec = Record<never, never>,
>(
  options: ManageOpenAIResponsesSessionBranchOptions<ExtraNeeds>,
) => {
  const extraNeedKeys = options.needs === undefined ? [] : Object.keys(options.needs);
  const baseNeeds = {
    upstream: required<UpstreamSnapshot>(),
    model: required<UpstreamModel>(),
    payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
    action: required<OpenAIResponsesAction>(),
  };
  const requestNeeds = (options.needs === undefined
    ? baseNeeds
    : { ...baseNeeds, ...options.needs }) as typeof baseNeeds & ExtraNeeds;

  const httpArmContract = {
    request: {
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
      },
    },
    response: {
      needs: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
      provides: {
        response: required<ProtocolOperationResult<'openaiResponses'>>(),
      },
    },
  };

  const wsArmContract = {
    request: {
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload<TextValue>>(),
        'outbound.ws.connectionKey': required<string>(),
      },
    },
    response: httpArmContract.response,
  };

  return defineBranch({
    name: options.name,
    services: service<UpstreamServices>(),
    request: requestNeeds,
    to: {
      ws: wsArmContract,
      http: httpArmContract,
    },
    execute: async (req, scope) => {
      const reqRecord = req as Record<string, unknown>;
      const upstream = reqRecord.upstream as UpstreamSnapshot;
      const model = reqRecord.model as UpstreamModel;
      const payload = reqRecord.payload as CanonicalOpenAIResponsesPayload<TextValue>;
      const action = reqRecord.action as OpenAIResponsesAction;

      type BranchHttpReq = Parameters<typeof scope.to.http>[0];
      type BranchWsReq = Parameters<typeof scope.to.ws>[0];
      const callHttp = (nextReq: unknown) => scope.to.http(nextReq as BranchHttpReq);

      if (action !== 'generate') {
        return await callHttp(req);
      }

      const session = scope.services.responsesSession;
      const wsService = scope.services.ws;
      const retentionSeconds = options.resolveRetentionSeconds(upstream, model);
      const wsEnabled = wsService !== undefined
        && options.resolveWebSocketEnabled(upstream, model)
        && payload.background !== true;

      const branchInputRecord: Record<string, unknown> = { upstream, model };
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          branchInputRecord[key] = reqRecord[key];
        }
      }
      const branchInput = branchInputRecord as ManageOpenAIResponsesSessionBranchInput<ExtraNeeds>;

      // Pure HTTP path (HTTP ingress, sub-requests, or WS disabled on upstream).
      if (!wsEnabled) {
        if (session === undefined || retentionSeconds <= 0) {
          return await callHttp(req);
        }
      }

      const scopeKey = options.resolveScopeKey(branchInput);
      const connectionKey = openAIResponsesWebSocketConnectionKey(upstream, scopeKey);
      const callWs = (nextReq: Record<string, unknown>) =>
        scope.to.ws({ ...nextReq, 'outbound.ws.connectionKey': connectionKey } as BranchWsReq);

      const externalState = hasExternalStateReference(payload);
      const canRead = !externalState && payload.input.length > 0;
      const prefixHasher = session?.prefixHasher;

      const state: {
        seed: IncrementalHashCheckpoint | null;
        scan: UpstreamResponsesPrefixScan | null;
        requestPropsHash: string | null;
      } = {
        seed: null,
        scan: null,
        requestPropsHash: null,
      };

      const ensureScan = (): UpstreamResponsesPrefixScan | null => {
        if (!canRead || prefixHasher === undefined) return null;
        if (state.scan !== null) return state.scan;
        state.seed ??= computeUpstreamResponsesPrefixSeed(prefixHasher, scopeKey, model.upstreamModelId);
        state.scan = scanOpenAIResponsesPrefixCandidates(prefixHasher, state.seed, payload.input);
        return state.scan;
      };

      const ensureRequestPropsHash = (): string | null => {
        if (prefixHasher === undefined) return null;
        state.requestPropsHash ??= computeOpenAIResponsesRequestPropsHash(prefixHasher, payload);
        return state.requestPropsHash;
      };

      let l2Loaded = false;
      let l2Cached: ContinuationCandidate | null = null;
      const resolveL2Continuation = async (): Promise<ContinuationCandidate | null> => {
        if (l2Loaded) return l2Cached;
        l2Loaded = true;
        if (session === undefined || retentionSeconds <= 0) return null;
        const scanned = ensureScan();
        if (scanned === null || scanned.candidatesDesc.length === 0) return null;
        const match = await session.lookupLongestPrefix(
          upstream.id,
          scanned.candidatesDesc.map(candidate => candidate.prefixHash),
          Date.now(),
        );
        if (match === null) return null;
        const hit = scanned.candidatesDesc.find(candidate => candidate.prefixHash === match.prefixHash);
        if (hit === undefined) {
          throw new Error(`Upstream responses session store returned unmatched prefixHash "${match.prefixHash}"`);
        }
        l2Cached = {
          hit,
          responseId: match.responseId,
          prefixHash: match.prefixHash,
          durable: true,
        };
        return l2Cached;
      };

      const resolveL1Continuation = (): ContinuationCandidate | null => {
        if (wsService === undefined || !canRead) return null;
        const peeked = wsService.peekState(connectionKey);
        if (peeked === null || !isOpenAIResponsesWebSocketLocalRecord(peeked.state)) return null;
        const record = peeked.state;
        if (record.scopeKey !== scopeKey || record.upstreamModelId !== model.upstreamModelId) {
          return null;
        }
        const propsHash = ensureRequestPropsHash();
        if (propsHash === null || record.requestPropsHash !== propsHash) {
          return null;
        }
        const scanned = ensureScan();
        if (scanned === null) return null;
        const hit = scanned.candidatesDesc.find(candidate => candidate.prefixHash === record.prefixHash);
        if (hit !== undefined) {
          return {
            hit,
            responseId: record.responseId,
            prefixHash: record.prefixHash,
            durable: record.durable,
          };
        }
        // Gracefully interrupted turns may end with zero items or only
        // reasoning items, which do not appear in durable boundary scans.
        // Hash the exact L1 prefix length directly so post-interrupt steers
        // reuse the live connection's `previous_response_id`.
        if (
          prefixHasher !== undefined
          && record.prefixLength > 0
          && record.prefixLength < payload.input.length
        ) {
          const seed = state.seed ?? (state.seed = computeUpstreamResponsesPrefixSeed(
            prefixHasher,
            scopeKey,
            model.upstreamModelId,
          ));
          const candidateHash = record.prefixLength >= scanned.hashedThroughIndex
            ? finalizeUpstreamResponsesPrefixHash(
                prefixHasher,
                advanceUpstreamResponsesPrefixStateMany(
                  prefixHasher,
                  scanned.stateAtHashedThrough,
                  payload.input.slice(scanned.hashedThroughIndex, record.prefixLength),
                ),
              )
            : finalizeUpstreamResponsesPrefixHash(
                prefixHasher,
                advanceUpstreamResponsesPrefixStateMany(
                  prefixHasher,
                  createUpstreamResponsesPrefixState(seed),
                  payload.input.slice(0, record.prefixLength),
                ),
              );
          if (candidateHash === record.prefixHash) {
            return {
              hit: { splitIndex: record.prefixLength, prefixHash: record.prefixHash },
              responseId: record.responseId,
              prefixHash: record.prefixHash,
              durable: record.durable,
            };
          }
        }
        return null;
      };

      const invalidatedResponseIds = new Set<string>();
      let suppressDurableWrite = false;
      let matchedHit: UpstreamResponsesPrefixCandidate | null = null;
      let chosenVia: 'ws' | 'http' = 'http';

      type BranchOutput = Awaited<ReturnType<typeof scope.to.http>>;
      let finalRes: BranchOutput | null = null;

      const withContinuation = (continuation: ContinuationCandidate | null): Record<string, unknown> => (
        continuation === null
          ? reqRecord
          : { ...reqRecord, payload: sliceDeltaPayload(payload, continuation) }
      );

      const invalidateContinuation = async (
        continuation: ContinuationCandidate,
        mismatch: 'not_found' | 'unsupported',
      ): Promise<void> => {
        invalidatedResponseIds.add(continuation.responseId);
        wsService?.clearState(connectionKey);
        if (mismatch === 'unsupported') suppressDurableWrite = true;
        if (continuation.durable && session !== undefined) {
          await session.deleteAncestors(upstream.id, continuation.prefixHash);
        }
      };

      // Shared helper for running Path 3 (Stateful HTTP) -> Path 4 (Stateless HTTP).
      const runHttpFallbackLadder = async (retryOn5xx: boolean): Promise<BranchOutput> => {
        chosenVia = 'http';
        matchedHit = null;
        const l2 = await resolveL2Continuation();
        if (l2 !== null && !invalidatedResponseIds.has(l2.responseId)) {
          const statefulCall = callHttp(withContinuation(l2));
          const statefulRes = await statefulCall;
          if (statefulRes.response.ok) {
            matchedHit = l2.hit;
            return statefulRes;
          }
          const error = statefulRes.response.error;
          if (error.kind === 'aborted') {
            return statefulRes;
          }
          const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(error);
          if (mismatch !== 'none') {
            scope.cancel(statefulCall);
            await invalidateContinuation(l2, mismatch);
          } else if (retryOn5xx && isHttpRetryableStatusOnStateful(error)) {
            scope.cancel(statefulCall);
          } else {
            // Includes HTTP 429 and client 4xx: return directly to failover.
            return statefulRes;
          }
        }
        return await callHttp(req);
      };

      // Helper for retrying stateless on an already-healthy WS socket after
      // `previous_response_not_found`. Returns null to signal HTTP fallback.
      const retryStatelessOnHealthyWs = async (
        allowFreshWsOnLimit: boolean,
      ): Promise<
        | { readonly kind: 'done'; readonly res: BranchOutput }
        | { readonly kind: 'fresh_ws' }
        | { readonly kind: 'http_fallback' }
      > => {
        const statelessCall = callWs(reqRecord);
        const statelessRes = await statelessCall;
        if (statelessRes.response.ok) {
          chosenVia = 'ws';
          matchedHit = null;
          return { kind: 'done', res: statelessRes };
        }
        const cls = classifyWsAttemptError(statelessRes.response.error, null);
        if (cls.kind === 'abort' || cls.kind === 'rate_limit' || cls.kind === 'client_4xx') {
          return { kind: 'done', res: statelessRes };
        }
        scope.cancel(statelessCall);
        if (allowFreshWsOnLimit && (cls.kind === 'connection_limit' || cls.kind === 'stale_connection')) {
          await wsService!.discardActive(connectionKey, cls.kind);
          return { kind: 'fresh_ws' };
        }
        if (cls.kind === 'handshake_rejected') {
          await wsService!.discardActive(connectionKey, cls.kind);
          wsService!.markHttpFallbackCooldown(connectionKey, WS_HANDSHAKE_FALLBACK_COOLDOWN_MS);
        } else if (cls.kind !== 'message_too_large') {
          await wsService!.discardActive(connectionKey, cls.kind);
        }
        return { kind: 'http_fallback' };
      };

      const resolveInitialWsContinuation = async (): Promise<ContinuationCandidate | null> => {
        const l1 = resolveL1Continuation();
        if (l1 !== null) {
          const scanned = ensureScan();
          const longestSplitIndex = scanned?.candidatesDesc[0]?.splitIndex ?? -1;
          // L1 already matches the latest boundary: avoid any DB RTT.
          if (l1.hit.splitIndex >= longestSplitIndex || retentionSeconds <= 0) {
            return l1;
          }
          // An intermediate HTTP turn may have advanced durable L2 past L1;
          // prefer the longer prefix when available.
          const l2 = await resolveL2Continuation();
          return l2 !== null && l2.hit.splitIndex > l1.hit.splitIndex ? l2 : l1;
        }
        return await resolveL2Continuation();
      };

      if (!wsEnabled || wsService.isHttpFallbackCoolingDown(connectionKey)) {
        finalRes = await runHttpFallbackLadder(wsEnabled);
      } else {
        // Path 1: Reuse existing WS (or open initial WS) with L1 -> L2 -> full.
        const initialContinuation = await resolveInitialWsContinuation();
        const attempt1Call = callWs(withContinuation(initialContinuation));
        const attempt1Res = await attempt1Call;

        let tryFreshWs = false;
        if (attempt1Res.response.ok) {
          finalRes = attempt1Res;
          chosenVia = 'ws';
          matchedHit = initialContinuation?.hit ?? null;
        } else {
          const cls1 = classifyWsAttemptError(attempt1Res.response.error, initialContinuation);
          switch (cls1.kind) {
          case 'abort':
          case 'rate_limit':
          case 'client_4xx':
            if (initialContinuation !== null) wsService.clearState(connectionKey);
            return attempt1Res;
          case 'previous_response_mismatch': {
            scope.cancel(attempt1Call);
            await invalidateContinuation(initialContinuation!, cls1.mismatch);
            const stateless = await retryStatelessOnHealthyWs(true);
            if (stateless.kind === 'done') {
              if (!stateless.res.response.ok) return stateless.res;
              finalRes = stateless.res;
            } else if (stateless.kind === 'fresh_ws') {
              tryFreshWs = true;
            }
            break;
          }
          case 'connection_limit':
          case 'stale_connection':
            scope.cancel(attempt1Call);
            await wsService.discardActive(connectionKey, cls1.kind);
            tryFreshWs = true;
            break;
          case 'handshake_rejected':
            scope.cancel(attempt1Call);
            await wsService.discardActive(connectionKey, cls1.kind);
            wsService.markHttpFallbackCooldown(connectionKey, WS_HANDSHAKE_FALLBACK_COOLDOWN_MS);
            break;
          case 'message_too_large':
            scope.cancel(attempt1Call);
            break;
          case 'server_5xx':
          case 'ws_transport_fallback':
            scope.cancel(attempt1Call);
            await wsService.discardActive(connectionKey, cls1.kind);
            break;
          }
        }

        // Path 2: Fresh WS after `websocket_connection_limit_reached` or stale socket.
        if (finalRes === null && tryFreshWs) {
          const l2 = await resolveL2Continuation();
          const freshContinuation = l2 !== null && !invalidatedResponseIds.has(l2.responseId) ? l2 : null;
          const attempt2Call = callWs(withContinuation(freshContinuation));
          const attempt2Res = await attempt2Call;
          if (attempt2Res.response.ok) {
            finalRes = attempt2Res;
            chosenVia = 'ws';
            matchedHit = freshContinuation?.hit ?? null;
          } else {
            const cls2 = classifyWsAttemptError(attempt2Res.response.error, freshContinuation);
            switch (cls2.kind) {
            case 'abort':
            case 'rate_limit':
            case 'client_4xx':
              if (freshContinuation !== null) wsService.clearState(connectionKey);
              return attempt2Res;
            case 'previous_response_mismatch': {
              scope.cancel(attempt2Call);
              await invalidateContinuation(freshContinuation!, cls2.mismatch);
              const stateless = await retryStatelessOnHealthyWs(false);
              if (stateless.kind === 'done') {
                if (!stateless.res.response.ok) return stateless.res;
                finalRes = stateless.res;
              }
              break;
            }
            case 'handshake_rejected':
              scope.cancel(attempt2Call);
              await wsService.discardActive(connectionKey, cls2.kind);
              wsService.markHttpFallbackCooldown(connectionKey, WS_HANDSHAKE_FALLBACK_COOLDOWN_MS);
              break;
            case 'message_too_large':
              scope.cancel(attempt2Call);
              break;
            default:
              scope.cancel(attempt2Call);
              await wsService.discardActive(connectionKey, cls2.kind);
              break;
            }
          }
        }

        // Path 3 (Stateful HTTP) -> Path 4 (Stateless HTTP).
        finalRes ??= await runHttpFallbackLadder(true);
      }

      if (!finalRes.response.ok) {
        return finalRes;
      }

      const eligibleForTracking = !externalState
        && payload.truncation !== 'auto'
        && payload.background !== true
        && prefixHasher !== undefined;

      if (!eligibleForTracking) {
        return finalRes;
      }

      const wsGeneration = chosenVia === 'ws' && wsService !== undefined
        ? wsService.activeGeneration(connectionKey)
        : null;
      const shouldWriteLocal = wsGeneration !== null;
      const shouldWriteDurable = session !== undefined
        && retentionSeconds > 0
        && !suppressDurableWrite
        && payload.store !== false;

      if (!shouldWriteLocal && !shouldWriteDurable) {
        return finalRes;
      }

      state.seed ??= computeUpstreamResponsesPrefixSeed(prefixHasher, scopeKey, model.upstreamModelId);
      const afterInputState = state.scan !== null
        ? advanceUpstreamResponsesPrefixStateMany(
            prefixHasher,
            state.scan.stateAtHashedThrough,
            payload.input.slice(state.scan.hashedThroughIndex),
          )
        : advanceUpstreamResponsesPrefixStateMany(
            prefixHasher,
            createUpstreamResponsesPrefixState(state.seed),
            payload.input,
          );

      const writeContext: UpstreamSessionPrefixWriteContext = {
        upstreamId: upstream.id,
        scopeKey,
        upstreamModelId: model.upstreamModelId,
        seed: state.seed,
        afterInputState,
        inputLength: payload.input.length,
        parentPrefixHash: matchedHit?.prefixHash ?? null,
        inputHasCompactionTrigger: payload.input.some(item => item.type === 'compaction_trigger'),
        retentionSeconds,
      };

      const localTarget: UpstreamSessionLocalWriteTarget | null = shouldWriteLocal
        ? {
            ws: wsService!,
            connectionKey,
            generation: wsGeneration,
            requestPropsHash: ensureRequestPropsHash()!,
            allowDurableFlag: options.resolveWebSocketDurable !== undefined
              ? options.resolveWebSocketDurable(upstream, model, payload)
              : (retentionSeconds > 0 && payload.store !== false),
          }
        : null;

      const durableTarget: UpstreamSessionDurableWriteTarget | null = shouldWriteDurable
        ? { session: session! }
        : null;

      const { head, body } = finalRes.response.value;
      return {
        ...finalRes,
        response: operationOk(
          head,
          wrapUpstreamSessionStream(scope, body, prefixHasher, writeContext, durableTarget, localTarget),
        ),
      };
    },
  });
};
