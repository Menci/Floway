import type { OpenAIResponsesSessionPolicy } from '../../registry.ts';
import type {
  UpstreamResponsesSessionRecord,
  UpstreamResponsesSessionStore,
} from '../../responses-session.ts';
import { operationOk } from '../error.ts';
import {
  advanceUpstreamResponsesPrefixStateMany,
  classifyOpenAIResponsesPreviousResponseMismatch,
  computeUpstreamResponsesExpiresAt,
  computeUpstreamResponsesPrefixSeed,
  computeUpstreamResponsesSessionKey,
  createUpstreamResponsesPrefixState,
  finalizeUpstreamResponsesPrefixHash,
  findLastCompactionIndex,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
  type UpstreamResponsesPrefixCandidate,
  type UpstreamResponsesPrefixScan,
  type UpstreamResponsesPrefixState,
} from '../lib/openai-responses-session.ts';
import type { OpenAIResponsesAction, OperationStreamError } from '../ops.ts';
import type { ProtocolOperationResult, UpstreamServices } from '../space.ts';
import {
  createStream,
  defineStep,
  optional,
  required,
  service,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import type { PolyHashDigest, PolyHashKey } from '@floway-dev/poly-hash';
import type { TextValue } from '@floway-dev/protocols/common';
import {
  createOpenAIResponsesEventAccumulator,
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel, UpstreamSnapshot } from '@floway-dev/upstream-shared';

export interface ManageOpenAIResponsesSessionOptions extends OpenAIResponsesSessionPolicy {
  readonly name: string;
}

interface UpstreamSessionWriteContext {
  readonly upstreamId: string;
  readonly upstreamSessionKey: string;
  readonly upstreamModelId: string;
  readonly seedDigest: PolyHashDigest;
  readonly afterInputState: UpstreamResponsesPrefixState;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
  readonly retentionSeconds: number;
}

interface Mode1LinkWriteContext {
  readonly upstreamId: string;
  readonly upstreamSessionKey: string;
  readonly upstreamModelId: string;
  readonly retentionSeconds: number;
}

const hasExternalStateReference = (payload: CanonicalOpenAIResponsesPayload<TextValue>): boolean =>
  payload.previous_response_id != null || payload.conversation != null || payload.prompt != null;

const isRetainedCompactionPrefixItem = (item: CanonicalOpenAIResponsesInputItem<TextValue>): boolean =>
  item.type === 'reasoning'
  || (item.type === 'message' && item.role === 'user')
  || isOpenAIResponsesCompactionItem(item);

const buildStoredRecord = (
  prefixHashKey: PolyHashKey,
  write: UpstreamSessionWriteContext,
  response: OpenAIResponsesResultEx,
  nowMs: number,
): UpstreamResponsesSessionRecord | null => {
  // Rely on the request-side `payload.truncation !== 'auto'` guard rather than
  // `response.truncation`: some upstreams such as LM Studio unconditionally
  // echo `truncation: 'auto'` on every response even when not requested.
  if (
    response.store === false
    || typeof response.id !== 'string'
    || response.id.length === 0
  ) {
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
  let parentPrefixHash: string | null;
  if (lastCompactionIndex >= 0) {
    // Persist a compaction root only when preceding items are retained
    // user/compaction items (or skipped reasoning), hashing all of `outputItems`.
    if (!outputItems.slice(0, lastCompactionIndex).every(isRetainedCompactionPrefixItem)) {
      return null;
    }
    prefixHash = finalizeUpstreamResponsesPrefixHash(
      prefixHashKey,
      advanceUpstreamResponsesPrefixStateMany(
        prefixHashKey,
        createUpstreamResponsesPrefixState(write.seedDigest),
        outputItems,
      ),
    );
    parentPrefixHash = null;
  } else {
    // `compaction_trigger` is ephemeral and never replayed by clients, so
    // persisting a turn that did not compact would create an unmatchable row.
    if (write.inputHasCompactionTrigger) return null;
    prefixHash = finalizeUpstreamResponsesPrefixHash(
      prefixHashKey,
      advanceUpstreamResponsesPrefixStateMany(prefixHashKey, write.afterInputState, outputItems),
    );
    parentPrefixHash = write.parentPrefixHash;
  }

  return {
    upstreamId: write.upstreamId,
    prefixHash,
    responseId: response.id,
    parentPrefixHash,
    expiresAt: computeUpstreamResponsesExpiresAt(nowMs, write.retentionSeconds),
  };
};

// Module-level wrapper keeps `createStream` isolated from `execute`'s
// lexical scope so `req.payload` stays eligible for GC once the stage returns.
const wrapUpstreamSessionStream = (
  scope: StageScope<UpstreamServices>,
  body: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  session: UpstreamResponsesSessionStore,
  writeContext: UpstreamSessionWriteContext,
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
            const nowMs = Date.now();
            const record = buildStoredRecord(session.prefixHashKey, writeContext, outcome.response, nowMs);
            if (record !== null) {
              await session.upsert(record);
            }
            if (
              outcome.response.store !== false
              && typeof outcome.response.id === 'string'
              && outcome.response.id.length > 0
            ) {
              session.noteCompletedResponse?.({
                upstreamId: writeContext.upstreamId,
                upstreamSessionKey: writeContext.upstreamSessionKey,
                upstreamModelId: writeContext.upstreamModelId,
                upstreamResponseId: outcome.response.id,
                expiresAt: computeUpstreamResponsesExpiresAt(nowMs, writeContext.retentionSeconds),
              });
            }
          }
        }
        yield item;
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [body] });

// Scalar-only Mode 1 stream wrapper: notes the completed upstream response id
// for downstream link persistence without buffering outputs or hashing prefixes.
const wrapMode1UpstreamSessionStream = (
  scope: StageScope<UpstreamServices>,
  body: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  session: UpstreamResponsesSessionStore,
  linkContext: Mode1LinkWriteContext,
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> =>
  createStream(scope, producer => (async function* () {
    const reader = producer.open(body);
    let lastResponseId = '';
    let lastStore: boolean | undefined;
    let noted = false;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        const event = item.value;
        if (
          event.type === 'response.queued'
          || event.type === 'response.created'
          || event.type === 'response.in_progress'
          || event.type === 'response.completed'
        ) {
          if (typeof event.response.id === 'string' && event.response.id.length > 0) {
            lastResponseId = event.response.id;
          }
          if (event.response.store !== undefined) {
            lastStore = event.response.store;
          }
        }
        if (!noted && event.type === 'response.completed') {
          noted = true;
          if (lastStore !== false && lastResponseId.length > 0) {
            session.noteCompletedResponse?.({
              upstreamId: linkContext.upstreamId,
              upstreamSessionKey: linkContext.upstreamSessionKey,
              upstreamModelId: linkContext.upstreamModelId,
              upstreamResponseId: lastResponseId,
              expiresAt: computeUpstreamResponsesExpiresAt(Date.now(), linkContext.retentionSeconds),
            });
          }
        }
        yield item;
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [body] });

// Maintains upstream OpenAI Responses stateful chains (`previous_response_id`)
// inside an upstream's own `openaiResponses` pipeline, directly ahead of
// outbound serialization so wire-level payload transforms see full input first.
//
// - Mode 1 fast path (`req.mode1UpstreamResponseId` set): skips prefix scanning
//   and `lookupLongestPrefix`, attaches `previous_response_id` directly,
//   returns pre-stream errors to the gateway without internal retry so the
//   gateway can expand deferred history and re-enter cleanly, and notes the
//   completed upstream response ID on `response.completed`.
// - Mode 2 read/write (decoupled):
//   - Read probes recent output boundaries whenever the upstream promises
//     positive retention (including `store: false` turns). On a pre-stream
//     mismatch it cancels the delta attempt, cascade-deletes ancestors, and
//     retries once statelessly so both attempts remain in HTTP capture.
//   - Write persists eligible turns when `payload.store !== false`,
//     `previous_response_id` was not rejected as unsupported, and the stream
//     completes with a replayable boundary output and `response.store !== false`,
//     awaiting persistence and noting the completed upstream response ID before
//     yielding `response.completed`.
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
        mode1UpstreamResponseId: optional<string>(),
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
      const mode1UpstreamResponseId = req.mode1UpstreamResponseId;
      if (mode1UpstreamResponseId !== undefined) {
        const mode1Res = await scope.next({
          ...req,
          payload: {
            ...req.payload,
            previous_response_id: mode1UpstreamResponseId,
          },
        });
        if (!mode1Res.response.ok) {
          return mode1Res;
        }
        const shouldNoteMode1Link = !(session.isWriteSuppressedForUpstream?.(req.upstream.id) ?? false)
          && req.payload.store !== false
          && req.payload.truncation !== 'auto'
          && req.payload.background !== true;
        if (!shouldNoteMode1Link || session.noteCompletedResponse === undefined) {
          return mode1Res;
        }
        const { head, body } = mode1Res.response.value;
        return {
          ...mode1Res,
          response: operationOk(
            head,
            wrapMode1UpstreamSessionStream(scope, body, session, {
              upstreamId: req.upstream.id,
              upstreamSessionKey: computeUpstreamResponsesSessionKey(session.prefixHashKey, scopeKey),
              upstreamModelId: req.model.upstreamModelId,
              retentionSeconds,
            }),
          ),
        };
      }

      const externalState = hasExternalStateReference(req.payload);
      const canRead = !externalState && req.payload.input.length > 0;

      let seedDigest: PolyHashDigest | null = null;
      let scan: UpstreamResponsesPrefixScan | null = null;
      let matchedHit: UpstreamResponsesPrefixCandidate | null = null;
      let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
      let suppressWrite = session.isWriteSuppressedForUpstream?.(req.upstream.id) ?? false;

      if (canRead) {
        const prefixHashKey = session.prefixHashKey;
        seedDigest = computeUpstreamResponsesPrefixSeed(
          prefixHashKey,
          scopeKey,
          req.model.upstreamModelId,
        );
        scan = scanOpenAIResponsesPrefixCandidates(prefixHashKey, seedDigest, req.payload.input);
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

      const prefixHashKey = session.prefixHashKey;
      seedDigest ??= computeUpstreamResponsesPrefixSeed(
        prefixHashKey,
        scopeKey,
        req.model.upstreamModelId,
      );
      const afterInputState = scan !== null
        ? advanceUpstreamResponsesPrefixStateMany(
            prefixHashKey,
            scan.stateAtHashedThrough,
            req.payload.input.slice(scan.hashedThroughIndex),
          )
        : advanceUpstreamResponsesPrefixStateMany(
            prefixHashKey,
            createUpstreamResponsesPrefixState(seedDigest),
            req.payload.input,
          );
      const writeContext: UpstreamSessionWriteContext = {
        upstreamId: req.upstream.id,
        upstreamSessionKey: computeUpstreamResponsesSessionKey(prefixHashKey, scopeKey),
        upstreamModelId: req.model.upstreamModelId,
        seedDigest,
        afterInputState,
        parentPrefixHash: matchedHit?.prefixHash ?? null,
        inputHasCompactionTrigger: req.payload.input.some(item => item.type === 'compaction_trigger'),
        retentionSeconds,
      };

      const { head, body } = finalRes.response.value;
      return {
        ...finalRes,
        response: operationOk(head, wrapUpstreamSessionStream(scope, body, session, writeContext)),
      };
    },
  });
