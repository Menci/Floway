import type {
  OpenAIResponsesSessionPolicy,
  OpenAIResponsesUpstreamLinkTarget,
  OpenAIResponsesUpstreamSessionMode,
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
  readonly seedDigest: PolyHashDigest;
  readonly afterInputState: UpstreamResponsesPrefixState;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
  readonly retentionSeconds: number;
}

const hasExternalStateReference = (payload: CanonicalOpenAIResponsesPayload<TextValue>): boolean =>
  payload.previous_response_id != null || payload.conversation != null || payload.prompt != null;

const isPersistablePayload = (payload: CanonicalOpenAIResponsesPayload<TextValue>): boolean =>
  payload.store !== false && payload.truncation !== 'auto' && payload.background !== true;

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
          }
        }
        yield item;
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [body] });

// Maintains upstream OpenAI Responses stateful chains (`previous_response_id`)
// inside an upstream's own `openaiResponses` pipeline. Runs ahead of outbound
// serialization so wire-level payload transforms see full input before
// prefix-matched delta slicing.
//
// - Direct upstream link (`upstreamMode.kind === 'direct'`): skips prefix
//   scanning and `lookupLongestPrefix`, attaches `previous_response_id`
//   directly, returns pre-stream errors to the gateway without internal retry
//   so the gateway can expand deferred history and re-enter cleanly, and emits
//   `'openaiResponses.stateful.linkTarget'` on persistable responses without
//   wrapping the stream.
// - Bypass (`upstreamMode.kind === 'bypass'`): forwards the request statelessly
//   without probing or updating upstream session state (used after a direct
//   probe learns the upstream does not support `previous_response_id`).
// - Prefix-matched session (decoupled read/write):
//   - Read probes recent output boundaries whenever the upstream promises
//     positive retention (including `store: false` turns). On a pre-stream
//     mismatch it cancels the delta attempt, cascade-deletes ancestors, and
//     retries once statelessly so both attempts remain in HTTP capture.
//   - Write: when persistable (`store !== false`, `truncation !== 'auto'`,
//     `background !== true`, no external state ref, not suppressed via an
//     `unsupported` rejection), emits `'openaiResponses.stateful.linkTarget'`
//     pre-stream and wraps the stream to persist the prefix hash before
//     yielding `response.completed` when the output ends on a replayable
//     boundary and `response.store !== false`.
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
        'openaiResponses.stateful.upstreamMode': optional<OpenAIResponsesUpstreamSessionMode>(),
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
        'openaiResponses.stateful.linkTarget': optional<OpenAIResponsesUpstreamLinkTarget>(),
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
      const upstreamMode = req['openaiResponses.stateful.upstreamMode'];
      const buildLinkTarget = (): OpenAIResponsesUpstreamLinkTarget => ({
        upstreamId: req.upstream.id,
        upstreamSessionKey: computeUpstreamResponsesSessionKey(session.prefixHashKey, scopeKey),
        upstreamModelId: req.model.upstreamModelId,
        retentionSeconds,
      });

      if (upstreamMode?.kind === 'bypass') {
        return await scope.next(req);
      }

      if (upstreamMode?.kind === 'direct') {
        const directRes = await scope.next({
          ...req,
          payload: {
            ...req.payload,
            previous_response_id: upstreamMode.previousResponseId,
          },
        });
        if (!directRes.response.ok) {
          return directRes;
        }
        return isPersistablePayload(req.payload)
          ? { ...directRes, 'openaiResponses.stateful.linkTarget': buildLinkTarget() }
          : directRes;
      }

      const externalState = hasExternalStateReference(req.payload);
      const canRead = !externalState && req.payload.input.length > 0;

      let seedDigest: PolyHashDigest | null = null;
      let scan: UpstreamResponsesPrefixScan | null = null;
      let matchedHit: UpstreamResponsesPrefixCandidate | null = null;
      let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
      let suppressWrite = false;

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

      const shouldWrite = !suppressWrite && !externalState && isPersistablePayload(req.payload);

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
        'openaiResponses.stateful.linkTarget': buildLinkTarget(),
      };
    },
  });
