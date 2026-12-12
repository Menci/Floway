import type { UpstreamModel } from '../../model.ts';
import type { UpstreamSnapshot } from '../../record.ts';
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
  createUpstreamResponsesPrefixState,
  finalizeUpstreamResponsesPrefixHash,
  findLastCompactionIndex,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
  type UpstreamResponsesPrefixCandidate,
  type UpstreamResponsesPrefixScan,
  type UpstreamResponsesPrefixState,
} from '../lib/openai-responses-session.ts';
import type { OperationStreamError } from '../ops.ts';
import type { ProtocolOperationResult, UpstreamServices } from '../space.ts';
import {
  createStream,
  defineStep,
  ok,
  optional,
  required,
  service,
  type HttpHeaders,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  createOpenAIResponsesEventAccumulator,
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';

export interface ManageOpenAIResponsesSessionOptions {
  readonly name: string;
  readonly resolveRetentionSeconds: (upstream: UpstreamSnapshot, model: UpstreamModel) => number;
  readonly resolveScopeHeaders?: (input: {
    readonly upstream: UpstreamSnapshot;
    readonly headers: HttpHeaders;
  }) => readonly (readonly [string, string])[];
}

interface UpstreamSessionWriteContext {
  readonly upstreamId: string;
  readonly upstreamVersion: number;
  readonly seedHash: string;
  readonly afterInputState: UpstreamResponsesPrefixState;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
  readonly retentionSeconds: number;
}

const hasExternalStateReference = (payload: CanonicalOpenAIResponsesPayload): boolean =>
  payload.previous_response_id != null || payload.conversation != null || payload.prompt != null;

const computeSeedHash = (
  resolveScopeHeaders: ManageOpenAIResponsesSessionOptions['resolveScopeHeaders'],
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  outboundHeaders: HttpHeaders | undefined,
): string => {
  const scopeHeaders = resolveScopeHeaders?.({ upstream, headers: outboundHeaders ?? [] }) ?? [];
  return computeUpstreamResponsesPrefixSeed(model.upstreamModelId, scopeHeaders);
};

// Strip upstream-echoed `previous_response_id` on injected turns so downstream
// response assembly preserves the client's own `previous_response_id` (`null`
// for stateless clients, gateway ID for ingress-stateful clients).
const stripInjectedPreviousResponseId = (
  event: OpenAIResponsesStreamEventEx,
): OpenAIResponsesStreamEventEx => {
  switch (event.type) {
  case 'response.queued':
  case 'response.created':
  case 'response.in_progress':
  case 'response.completed':
  case 'response.incomplete':
  case 'response.failed': {
    if (!Object.hasOwn(event.response, 'previous_response_id')) return event;
    const { previous_response_id: _stripped, ...response } = event.response;
    return { ...event, response };
  }
  default:
    return event;
  }
};

const isRetainedCompactionPrefixItem = (item: CanonicalOpenAIResponsesInputItem): boolean =>
  item.type === 'reasoning'
  || (item.type === 'message' && item.role === 'user')
  || isOpenAIResponsesCompactionItem(item);

const buildStoredRecord = (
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
      advanceUpstreamResponsesPrefixStateMany(createUpstreamResponsesPrefixState(write.seedHash), outputItems),
    );
    parentPrefixHash = null;
  } else {
    // `compaction_trigger` is ephemeral and never replayed by clients, so
    // persisting a turn that did not compact would create an unmatchable row.
    if (write.inputHasCompactionTrigger) return null;
    prefixHash = finalizeUpstreamResponsesPrefixHash(
      advanceUpstreamResponsesPrefixStateMany(write.afterInputState, outputItems),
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
  options: {
    readonly session: UpstreamResponsesSessionStore;
    readonly writeContext: UpstreamSessionWriteContext | null;
    readonly stripPreviousResponseId: boolean;
  },
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> => {
  const { session, writeContext, stripPreviousResponseId } = options;
  return createStream(scope, producer => (async function* () {
    const reader = producer.open(body);
    const accumulator = writeContext === null ? null : createOpenAIResponsesEventAccumulator();
    let persisted = false;
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        accumulator?.accept(item.value);
        if (!persisted && writeContext !== null && item.value.type === 'response.completed') {
          persisted = true;
          const outcome = accumulator!.outcome();
          if (outcome.kind === 'response' && outcome.event.type === 'response.completed') {
            const record = buildStoredRecord(writeContext, outcome.response, Date.now());
            if (record !== null) {
              await session.upsert(record, writeContext.upstreamVersion);
            }
          }
        }
        if (stripPreviousResponseId) {
          const scrubbed = stripInjectedPreviousResponseId(item.value);
          yield scrubbed === item.value ? item : ok(scrubbed);
        } else {
          yield item;
        }
      }
    } finally {
      reader.discard();
    }
  })(), { moveResources: [body] });
};

// Maintains upstream OpenAI Responses prefix chains (`previous_response_id`)
// inside an upstream's own `openaiResponses` pipeline, directly ahead of
// outbound serialization so wire-level payload transforms see full input first.
//
// Read and write are decoupled:
// - Read probes recent output boundaries whenever the upstream promises
//   positive retention (including `store: false` turns). On a pre-stream
//   mismatch it cancels the delta attempt, cascade-deletes ancestors, and
//   retries once statelessly so both attempts remain in HTTP capture.
// - Write persists eligible turns when `payload.store !== false`,
//   `previous_response_id` was not rejected as unsupported, and the stream
//   completes with a replayable boundary output and `response.store !== false`,
//   awaiting persistence before yielding `response.completed`.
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
        payload: required<CanonicalOpenAIResponsesPayload>(),
        'outbound.http.headers': optional<HttpHeaders>(),
      },
      provides: {
        payload: required<CanonicalOpenAIResponsesPayload>(),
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
      const session = scope.services.responsesSession;
      if (session === undefined) {
        return await scope.next(req);
      }

      const retentionSeconds = options.resolveRetentionSeconds(req.upstream, req.model);
      if (retentionSeconds <= 0) {
        return await scope.next(req);
      }

      const externalState = hasExternalStateReference(req.payload);
      const canRead = !externalState && req.payload.input.length > 0;

      let seedHash: string | null = null;
      let scan: UpstreamResponsesPrefixScan | null = null;
      let matchedHit: UpstreamResponsesPrefixCandidate | null = null;
      let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
      let suppressWrite = false;

      if (canRead) {
        seedHash = computeSeedHash(
          options.resolveScopeHeaders,
          req.upstream,
          req.model,
          req['outbound.http.headers'],
        );
        scan = scanOpenAIResponsesPrefixCandidates(seedHash, req.payload.input);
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

      const injectedPreviousResponseId = matchedHit !== null;
      const shouldWrite = !suppressWrite
        && req.payload.store !== false
        && !externalState
        && req.payload.truncation !== 'auto'
        && req.payload.background !== true;

      if (!injectedPreviousResponseId && !shouldWrite) {
        return finalRes;
      }

      let writeContext: UpstreamSessionWriteContext | null = null;
      if (shouldWrite) {
        seedHash ??= computeSeedHash(
          options.resolveScopeHeaders,
          req.upstream,
          req.model,
          req['outbound.http.headers'],
        );
        const afterInputState = scan !== null
          ? advanceUpstreamResponsesPrefixStateMany(
              scan.stateAtHashedThrough,
              req.payload.input.slice(scan.hashedThroughIndex),
            )
          : advanceUpstreamResponsesPrefixStateMany(
              createUpstreamResponsesPrefixState(seedHash),
              req.payload.input,
            );
        writeContext = {
          upstreamId: req.upstream.id,
          upstreamVersion: req.upstream.version,
          seedHash,
          afterInputState,
          parentPrefixHash: matchedHit?.prefixHash ?? null,
          inputHasCompactionTrigger: req.payload.input.some(item => item.type === 'compaction_trigger'),
          retentionSeconds,
        };
      }

      const { head, body } = finalRes.response.value;
      return {
        ...finalRes,
        response: operationOk(head, wrapUpstreamSessionStream(scope, body, {
          session,
          writeContext,
          stripPreviousResponseId: injectedPreviousResponseId,
        })),
      };
    },
  });
