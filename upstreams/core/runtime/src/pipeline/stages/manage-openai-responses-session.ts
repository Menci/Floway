import {
  WebSocketMessageTooLargeError,
  WebSocketStaleConnectionError,
  type UpstreamWebSocketService,
} from '../../outbound-websocket.ts';
import type {
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from '../../responses-session.ts';
import { abortedError, operationOk } from '../error.ts';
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
import { WebSocketUpgradeRejectedError } from '@floway-dev/http';
import type { TextValue } from '@floway-dev/json-shared';
import {
  createStream,
  defineBranch,
  required,
  service,
  type Err,
  type PickTypedSpec,
  type StageScope,
  type Stream,
  type TypedKeySpec,
} from '@floway-dev/pipeline';
import {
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
  readonly resolveRetentionSeconds: (input: ManageOpenAIResponsesSessionBranchInput<ExtraNeeds>) => number;
  readonly resolveScopeKey: (input: ManageOpenAIResponsesSessionBranchInput<ExtraNeeds>) => string;
  readonly resolveWebSocketEnabled: (input: ManageOpenAIResponsesSessionBranchInput<ExtraNeeds>) => boolean;
}

interface UpstreamSessionPrefixWriteContext {
  readonly seed: IncrementalHashCheckpoint;
  readonly afterInputState: UpstreamResponsesPrefixState;
  readonly inputLength: number;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
}

// Connection-local L1 cache entry stored inside the opaque `UpstreamServices.ws`
// state slot. Tracks both `store: false` and `store: true` turns on the live
// WebSocket connection so consecutive turns reuse the upstream connection cache
// with zero DB RTT.
interface OpenAIResponsesWebSocketLocalRecord {
  readonly upstreamModelId: string;
  readonly requestPropsHash: string;
  readonly prefixHash: string;
  readonly prefixLength: number;
  readonly responseId: string;
  readonly durable: boolean;
}

interface UpstreamSessionLocalWriteTarget {
  readonly ws: UpstreamWebSocketService;
  readonly connectionKey: string;
  readonly generation: number;
  readonly upstreamModelId: string;
  readonly requestPropsHash: string;
}

interface UpstreamSessionDurableWriteTarget {
  readonly session: UpstreamResponsesSessionStore;
  readonly upstreamId: string;
  readonly retentionSeconds: number;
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
) => {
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
    responseId: response.id,
  };
};

const buildDurableRecord = (
  chain: CompletedPrefixChain,
  durableTarget: UpstreamSessionDurableWriteTarget,
  response: OpenAIResponsesResultEx,
  nowMs: number,
): UpstreamResponsesSessionRecord | null => {
  if (response.store === false) return null;
  return {
    upstreamId: durableTarget.upstreamId,
    prefixHash: chain.prefixHash,
    responseId: chain.responseId,
    parentPrefixHash: chain.parentPrefixHash,
    expiresAt: computeUpstreamResponsesExpiresAt(nowMs, durableTarget.retentionSeconds),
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
    let persisted = false;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        // Once the foreground client has disconnected or hard-interrupted this
        // turn, the client will never observe the remaining tail, so skip L1/L2
        // session mutations to avoid corrupting a concurrent turn on the same
        // key or persisting unreachable prefixes.
        if (producer.services.attemptRetention?.foregroundAborted) {
          yield item;
          continue;
        }
        if (!persisted && item.value.type === 'response.completed') {
          persisted = true;
          const chain = buildCompletedPrefixChain(prefixHasher, writeContext, item.value.response);
          if (chain !== null) {
            const durableRecord = durableTarget !== null
              ? buildDurableRecord(chain, durableTarget, item.value.response, Date.now())
              : null;
            if (localTarget !== null) {
              const localRecord: OpenAIResponsesWebSocketLocalRecord = {
                upstreamModelId: localTarget.upstreamModelId,
                requestPropsHash: localTarget.requestPropsHash,
                prefixHash: chain.prefixHash,
                prefixLength: chain.prefixLength,
                responseId: chain.responseId,
                durable: durableRecord !== null,
              };
              localTarget.ws.setState(localTarget.generation, localRecord);
            }
            if (durableRecord !== null && durableTarget !== null) {
              await durableTarget.session.upsert(durableRecord);
            }
          } else if (localTarget !== null) {
            localTarget.ws.clearState(localTarget.connectionKey);
          }
        } else if (!persisted && item.value.type === 'response.incomplete') {
          persisted = true;
          if (localTarget !== null) {
            const interruptedChain = item.value.response.incomplete_details?.reason === 'interrupted'
              ? buildInterruptedLocalPrefixChain(prefixHasher, writeContext, item.value.response)
              : null;
            if (interruptedChain !== null) {
              const localRecord: OpenAIResponsesWebSocketLocalRecord = {
                upstreamModelId: localTarget.upstreamModelId,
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
  readonly durable: boolean;
}

type WsAttemptFailureClass =
  | { readonly kind: 'abort' }
  | { readonly kind: 'rate_limit' }
  | { readonly kind: 'client_4xx' }
  | {
    readonly kind: 'previous_response_mismatch';
    readonly mismatch: 'not_found' | 'unsupported';
    readonly continuation: ContinuationCandidate;
  }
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
    if (error.error instanceof WebSocketUpgradeRejectedError) {
      return { kind: 'handshake_rejected' };
    }
    if (error.error instanceof WebSocketStaleConnectionError) {
      return { kind: 'stale_connection' };
    }
    if (error.error instanceof WebSocketMessageTooLargeError) {
      return { kind: 'message_too_large' };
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
      return { kind: 'previous_response_mismatch', mismatch, continuation: usedContinuation };
    }
  }
  if (status >= 500) {
    return { kind: 'server_5xx' };
  }
  return { kind: 'client_4xx' };
};

const isHttpServerError = (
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
//      - Healthy-WS `previous_response_id` mismatch (`not_found` or `unsupported`):
//        evict L1 (+ L2 ancestors if durable) and retry stateless on the healthy
//        WS before considering HTTP.
//      - `429` or non-mismatch client `4xx`: evict L1 (if continuation) and
//        return immediately to failover without retrying HTTP on this upstream.
//   2. Fresh WS (`websocket_connection_limit_reached` or stale reused socket):
//      discard socket and reconnect with durable L2 (if available) or full.
//   3. Stateful HTTP (active handshake cooldown, Path 2 failure, non-401/429
//      handshake rejection, pre-first-event transport/contract error,
//      `websocket_message_too_large`, or WS `5xx`), when a non-invalidated
//      durable L2 record exists. Aborts, HTTP transport errors, `429`, and
//      non-mismatch `4xx` return immediately to failover.
//   4. Stateless HTTP (when Path 3 fails with `previous_response_id` mismatch
//      or `5xx`, or when no non-invalidated durable L2 exists).
//
// Once `scope.signal.aborted` flips (including when a failed wire attempt
// disarms retention after foreground disconnect), the branch returns without
// retries or fallbacks; when `attemptRetention.foregroundAborted` is true
// during a retained 2xx drain, the branch skips L1/L2 session mutations.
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
    shortCircuit: {
      response: required<Err<ProtocolOperationError<'openaiResponses'>>>(),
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

      const branchInputRecord: Record<string, unknown> = { upstream, model };
      for (const key of extraNeedKeys) {
        if (Object.hasOwn(reqRecord, key)) {
          branchInputRecord[key] = reqRecord[key];
        }
      }
      const branchInput = branchInputRecord as ManageOpenAIResponsesSessionBranchInput<ExtraNeeds>;

      const session = scope.services.responsesSession;
      const wsService = scope.services.ws;
      const retentionSeconds = options.resolveRetentionSeconds(branchInput);
      const wsEnabled = wsService !== undefined
        && options.resolveWebSocketEnabled(branchInput)
        && payload.background !== true;

      if (!wsEnabled) {
        if (session === undefined || retentionSeconds <= 0) {
          return await callHttp(req);
        }
      }

      const scopeKey = options.resolveScopeKey(branchInput);
      const connectionKey = JSON.stringify([upstream.id, upstream.version, scopeKey]);
      const callWs = (nextReq: Record<string, unknown>) =>
        scope.to.ws({ ...nextReq, 'outbound.ws.connectionKey': connectionKey } as BranchWsReq);

      const externalState = hasExternalStateReference(payload);
      const canRead = !externalState && payload.input.length > 0;

      let scanResult: {
        readonly seed: IncrementalHashCheckpoint;
        readonly scan: UpstreamResponsesPrefixScan;
      } | null = null;
      let requestPropsHash: string | null = null;

      const ensureScan = (hasher: IncrementalByteHasher): {
        readonly seed: IncrementalHashCheckpoint;
        readonly scan: UpstreamResponsesPrefixScan;
      } => {
        if (scanResult === null) {
          const seed = computeUpstreamResponsesPrefixSeed(hasher, scopeKey, model.upstreamModelId);
          scanResult = {
            seed,
            scan: scanOpenAIResponsesPrefixCandidates(hasher, seed, payload.input),
          };
        }
        return scanResult;
      };

      const getCachedScan = () => scanResult;

      const ensureRequestPropsHash = (hasher: IncrementalByteHasher): string => {
        requestPropsHash ??= computeOpenAIResponsesRequestPropsHash(hasher, payload);
        return requestPropsHash;
      };

      let l2Loaded = false;
      let l2Cached: ContinuationCandidate | null = null;
      const resolveL2Continuation = async (): Promise<ContinuationCandidate | null> => {
        if (l2Loaded) return l2Cached;
        l2Loaded = true;
        if (!canRead || session === undefined || retentionSeconds <= 0) return null;
        const { scan } = ensureScan(session.prefixHasher);
        if (scan.candidatesDesc.length === 0) return null;
        const match = await session.lookupLongestPrefix(
          upstream.id,
          scan.candidatesDesc.map(candidate => candidate.prefixHash),
          Date.now(),
        );
        if (match === null) return null;
        const hit = scan.candidatesDesc.find(candidate => candidate.prefixHash === match.prefixHash);
        if (hit === undefined) {
          throw new Error(`Upstream responses session store returned unmatched prefixHash "${match.prefixHash}"`);
        }
        l2Cached = {
          hit,
          responseId: match.responseId,
          durable: true,
        };
        return l2Cached;
      };

      const resolveL1Continuation = (ws: UpstreamWebSocketService): {
        readonly candidate: ContinuationCandidate;
        readonly scan: UpstreamResponsesPrefixScan;
      } | null => {
        if (!canRead || session === undefined) return null;
        const peeked = ws.peekState(connectionKey);
        if (peeked === null) return null;
        const record = peeked as OpenAIResponsesWebSocketLocalRecord;
        if (record.upstreamModelId !== model.upstreamModelId) {
          return null;
        }
        const hasher = session.prefixHasher;
        if (record.requestPropsHash !== ensureRequestPropsHash(hasher)) {
          return null;
        }
        const { seed, scan } = ensureScan(hasher);
        const hit = scan.candidatesDesc.find(candidate => candidate.prefixHash === record.prefixHash);
        if (hit !== undefined) {
          return {
            candidate: {
              hit,
              responseId: record.responseId,
              durable: record.durable,
            },
            scan,
          };
        }
        // Gracefully interrupted turns may end with zero items or only
        // reasoning items, which do not appear in durable boundary scans.
        // Hash the exact L1 prefix length directly so post-interrupt steers
        // reuse the live connection's `previous_response_id`.
        if (record.prefixLength > 0 && record.prefixLength < payload.input.length) {
          const candidateHash = record.prefixLength >= scan.hashedThroughIndex
            ? finalizeUpstreamResponsesPrefixHash(
                hasher,
                advanceUpstreamResponsesPrefixStateMany(
                  hasher,
                  scan.stateAtHashedThrough,
                  payload.input.slice(scan.hashedThroughIndex, record.prefixLength),
                ),
              )
            : finalizeUpstreamResponsesPrefixHash(
                hasher,
                advanceUpstreamResponsesPrefixStateMany(
                  hasher,
                  createUpstreamResponsesPrefixState(seed),
                  payload.input.slice(0, record.prefixLength),
                ),
              );
          if (candidateHash === record.prefixHash) {
            return {
              candidate: {
                hit: { splitIndex: record.prefixLength, prefixHash: record.prefixHash },
                responseId: record.responseId,
                durable: record.durable,
              },
              scan,
            };
          }
        }
        return null;
      };

      const invalidatedResponseIds = new Set<string>();
      let suppressSessionWrite = false;

      type BranchOutput = Awaited<ReturnType<typeof scope.to.http>>;
      type BranchShortCircuit = { readonly response: Err<ProtocolOperationError<'openaiResponses'>> };
      type AttemptResult =
        | { readonly kind: 'aborted'; readonly res: BranchShortCircuit }
        | {
          readonly kind: 'result';
          readonly res: BranchOutput;
          readonly ws: UpstreamWebSocketService | null;
          readonly matchedHit: UpstreamResponsesPrefixCandidate | null;
        };
      type WsAttemptOutcome =
        | { readonly kind: 'done'; readonly outcome: AttemptResult }
        | { readonly kind: 'fresh_ws' }
        | { readonly kind: 'http_fallback' };
      let outcome: AttemptResult | null = null;

      const abortedAttempt = (): AttemptResult => ({
        kind: 'aborted',
        res: { response: abortedError(scope.signal) },
      });

      const resultAttempt = (
        res: BranchOutput,
        ws: UpstreamWebSocketService | null = null,
        matchedHit: UpstreamResponsesPrefixCandidate | null = null,
      ): AttemptResult => ({ kind: 'result', res, ws, matchedHit });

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
        if (mismatch === 'unsupported') suppressSessionWrite = true;
        if (continuation.durable) {
          if (session === undefined) {
            throw new Error('Durable continuation requires UpstreamServices.responsesSession');
          }
          await session.deleteAncestors(upstream.id, continuation.hit.prefixHash);
        }
      };

      const runHttpFallbackLadder = async (retryOn5xx: boolean): Promise<AttemptResult> => {
        const l2 = await resolveL2Continuation();
        if (scope.signal.aborted) {
          return abortedAttempt();
        }
        if (l2 !== null && !invalidatedResponseIds.has(l2.responseId)) {
          const statefulCall = callHttp(withContinuation(l2));
          const statefulRes = await statefulCall;
          if (statefulRes.response.ok) {
            return resultAttempt(statefulRes, null, l2.hit);
          }
          if (scope.signal.aborted) {
            return resultAttempt(statefulRes);
          }
          const error = statefulRes.response.error;
          const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(error);
          if (mismatch !== 'none') {
            scope.cancel(statefulCall);
            await invalidateContinuation(l2, mismatch);
            if (scope.signal.aborted) {
              return abortedAttempt();
            }
          } else if (retryOn5xx && isHttpServerError(error)) {
            scope.cancel(statefulCall);
          } else {
            // Non-retryable errors (aborted, transport, HTTP 429, and non-mismatch client 4xx) return directly.
            return resultAttempt(statefulRes);
          }
        }
        return resultAttempt(await callHttp(req));
      };

      const runWsAttempt = async (
        ws: UpstreamWebSocketService,
        continuation: ContinuationCandidate | null,
        allowFreshWs: boolean,
      ): Promise<WsAttemptOutcome> => {
        const attemptCall = callWs(withContinuation(continuation));
        const attemptRes = await attemptCall;
        if (attemptRes.response.ok) {
          return {
            kind: 'done',
            outcome: resultAttempt(attemptRes, ws, continuation?.hit ?? null),
          };
        }
        if (scope.signal.aborted) {
          return { kind: 'done', outcome: resultAttempt(attemptRes) };
        }
        const cls = classifyWsAttemptError(attemptRes.response.error, continuation);
        switch (cls.kind) {
        case 'abort':
        case 'rate_limit':
        case 'client_4xx':
          if (allowFreshWs && continuation !== null) ws.clearState(connectionKey);
          return { kind: 'done', outcome: resultAttempt(attemptRes) };
        case 'previous_response_mismatch':
          scope.cancel(attemptCall);
          await invalidateContinuation(cls.continuation, cls.mismatch);
          if (scope.signal.aborted) {
            return { kind: 'done', outcome: abortedAttempt() };
          }
          return await runWsAttempt(ws, null, allowFreshWs);
        case 'connection_limit':
        case 'stale_connection':
          scope.cancel(attemptCall);
          await ws.discardActive(connectionKey, cls.kind);
          if (scope.signal.aborted) {
            return { kind: 'done', outcome: abortedAttempt() };
          }
          return allowFreshWs ? { kind: 'fresh_ws' } : { kind: 'http_fallback' };
        case 'handshake_rejected':
          scope.cancel(attemptCall);
          await ws.discardActive(connectionKey, cls.kind);
          ws.markHttpFallbackCooldown(connectionKey, WS_HANDSHAKE_FALLBACK_COOLDOWN_MS);
          if (scope.signal.aborted) {
            return { kind: 'done', outcome: abortedAttempt() };
          }
          return { kind: 'http_fallback' };
        case 'message_too_large':
          scope.cancel(attemptCall);
          return { kind: 'http_fallback' };
        case 'server_5xx':
        case 'ws_transport_fallback':
          scope.cancel(attemptCall);
          await ws.discardActive(connectionKey, cls.kind);
          if (scope.signal.aborted) {
            return { kind: 'done', outcome: abortedAttempt() };
          }
          return { kind: 'http_fallback' };
        }
      };

      const resolveInitialWsContinuation = async (ws: UpstreamWebSocketService): Promise<ContinuationCandidate | null> => {
        const l1 = resolveL1Continuation(ws);
        if (l1 !== null) {
          if (retentionSeconds <= 0) {
            return l1.candidate;
          }
          const longestCandidate = l1.scan.candidatesDesc[0];
          // L1 already matches the latest boundary: avoid any DB RTT.
          if (longestCandidate === undefined || l1.candidate.hit.splitIndex >= longestCandidate.splitIndex) {
            return l1.candidate;
          }
          // An intermediate HTTP turn may have advanced durable L2 past L1;
          // prefer the longer prefix when available.
          const l2 = await resolveL2Continuation();
          return l2 !== null && l2.hit.splitIndex > l1.candidate.hit.splitIndex ? l2 : l1.candidate;
        }
        return await resolveL2Continuation();
      };

      if (!wsEnabled || wsService.isHttpFallbackCoolingDown(connectionKey)) {
        outcome = await runHttpFallbackLadder(wsEnabled);
      } else {
        const initialContinuation = await resolveInitialWsContinuation(wsService);
        if (scope.signal.aborted) {
          outcome = abortedAttempt();
        } else {
          const attempt1 = await runWsAttempt(wsService, initialContinuation, true);
          if (attempt1.kind === 'done') {
            outcome = attempt1.outcome;
          } else if (attempt1.kind === 'fresh_ws') {
            const l2 = await resolveL2Continuation();
            if (scope.signal.aborted) {
              outcome = abortedAttempt();
            } else {
              const freshContinuation = l2 !== null && !invalidatedResponseIds.has(l2.responseId) ? l2 : null;
              const attempt2 = await runWsAttempt(wsService, freshContinuation, false);
              if (attempt2.kind === 'done') {
                outcome = attempt2.outcome;
              }
            }
          }

          outcome ??= await runHttpFallbackLadder(true);
        }
      }

      if (outcome.kind === 'aborted') {
        return outcome.res;
      }

      const { res: finalRes, ws: chosenWs, matchedHit } = outcome;
      if (!finalRes.response.ok || scope.services.attemptRetention?.foregroundAborted) {
        return finalRes;
      }

      if (
        externalState
        || payload.truncation === 'auto'
        || payload.background === true
        || session === undefined
      ) {
        return finalRes;
      }

      const prefixHasher = session.prefixHasher;
      const wsGeneration = chosenWs !== null ? chosenWs.activeGeneration(connectionKey) : null;
      const shouldWriteLocal = chosenWs !== null && wsGeneration !== null && !suppressSessionWrite;
      const shouldWriteDurable = retentionSeconds > 0
        && !suppressSessionWrite
        && payload.store !== false;

      if (!shouldWriteLocal && !shouldWriteDurable) {
        return finalRes;
      }

      const cachedScan = getCachedScan();
      const seed = cachedScan?.seed
        ?? computeUpstreamResponsesPrefixSeed(prefixHasher, scopeKey, model.upstreamModelId);
      const afterInputState = cachedScan !== null
        ? advanceUpstreamResponsesPrefixStateMany(
            prefixHasher,
            cachedScan.scan.stateAtHashedThrough,
            payload.input.slice(cachedScan.scan.hashedThroughIndex),
          )
        : advanceUpstreamResponsesPrefixStateMany(
            prefixHasher,
            createUpstreamResponsesPrefixState(seed),
            payload.input,
          );

      const writeContext: UpstreamSessionPrefixWriteContext = {
        seed,
        afterInputState,
        inputLength: payload.input.length,
        parentPrefixHash: matchedHit?.prefixHash ?? null,
        inputHasCompactionTrigger: payload.input.some(item => item.type === 'compaction_trigger'),
      };

      const localTarget: UpstreamSessionLocalWriteTarget | null = shouldWriteLocal
        ? {
            ws: chosenWs,
            connectionKey,
            generation: wsGeneration,
            upstreamModelId: model.upstreamModelId,
            requestPropsHash: ensureRequestPropsHash(prefixHasher),
          }
        : null;

      const durableTarget: UpstreamSessionDurableWriteTarget | null = shouldWriteDurable
        ? {
            session,
            upstreamId: upstream.id,
            retentionSeconds,
          }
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
