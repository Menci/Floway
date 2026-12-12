import type {
  StoredUpstreamResponsesState,
  UpstreamResponsesStateBackend,
} from '../../../../../repo/types.ts';
import type { GatewayServices } from '../../../common/index.ts';
import { containsCompactionTrigger } from '../lib/compact.ts';
import {
  advanceUpstreamResponsesPrefixHashMany,
  classifyOpenAIResponsesPreviousResponseMismatch,
  computeUpstreamResponsesExpiresAt,
  computeUpstreamResponsesPrefixSeed,
  findLastCompactionIndex,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
  type UpstreamResponsesPrefixCandidate,
  type UpstreamResponsesPrefixScan,
} from '../lib/upstream-session.ts';
import {
  defineStep,
  ok,
  optional,
  required,
  service,
  transformStream,
  type HttpHeaders,
  type StageScope,
  type Stream,
} from '@floway-dev/pipeline';
import {
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
  type OpenAIResponsesStreamEventEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  upstreamRegistry,
  type OperationStreamError,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamRegistration,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

interface UpstreamSessionWriteContext {
  readonly upstreamId: string;
  readonly upstreamVersion: number;
  readonly apiKeyId: string;
  readonly seedHash: string;
  readonly afterInputHash: string;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
  readonly retentionSeconds: number;
}

const hasExternalStateReference = (payload: CanonicalOpenAIResponsesPayload): boolean =>
  payload.conversation != null || payload.prompt != null;

const computeSeedHash = (
  registration: UpstreamRegistration,
  upstream: UpstreamSnapshot,
  model: UpstreamModel,
  inboundHeaders: HttpHeaders,
): string => {
  const scopeHeaders = registration.getOpenAIResponsesStateScopeHeaders?.(upstream, inboundHeaders) ?? [];
  return computeUpstreamResponsesPrefixSeed(model.upstreamModelId, scopeHeaders);
};

// Strip upstream-echoed `previous_response_id` on injected turns so downstream
// `completeResponseResource` preserves the client's own `previous_response_id`
// (`null` for stateless clients, gateway ID for ingress-stateful clients).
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
  (item.type === 'message' && item.role === 'user')
  || isOpenAIResponsesCompactionItem(item);

const buildStoredRecord = (
  write: UpstreamSessionWriteContext,
  response: OpenAIResponsesResultEx,
  nowMs: number,
): StoredUpstreamResponsesState | null => {
  if (response.store === false || typeof response.id !== 'string' || response.id.length === 0) {
    return null;
  }
  const outputItems = outputItemsToReplayableInputItems(response.output);
  if (outputItems === null || outputItems.length === 0 || !isOpenAIResponsesOutputBoundaryItem(outputItems.at(-1)!)) {
    return null;
  }

  const lastCompactionIndex = findLastCompactionIndex(outputItems);
  let prefixHash: string;
  let parentPrefixHash: string | null;
  if (lastCompactionIndex >= 0) {
    // Persist a compaction root only when preceding items are retained
    // user/compaction items, hashing all of `outputItems` to keep them in the key.
    if (!outputItems.slice(0, lastCompactionIndex).every(isRetainedCompactionPrefixItem)) {
      return null;
    }
    prefixHash = advanceUpstreamResponsesPrefixHashMany(write.seedHash, outputItems);
    parentPrefixHash = null;
  } else {
    // `compaction_trigger` is ephemeral and never replayed by clients, so
    // persisting a turn that did not compact would create an unmatchable row.
    if (write.inputHasCompactionTrigger) return null;
    prefixHash = advanceUpstreamResponsesPrefixHashMany(write.afterInputHash, outputItems);
    parentPrefixHash = write.parentPrefixHash;
  }

  return {
    upstreamId: write.upstreamId,
    apiKeyId: write.apiKeyId,
    prefixHash,
    responseId: response.id,
    parentPrefixHash,
    expiresAt: computeUpstreamResponsesExpiresAt(nowMs, write.retentionSeconds),
  };
};

// Module-level wrapper keeps `transformStream` isolated from `execute`'s
// lexical scope so `req.payload` stays eligible for GC once the stage returns.
const wrapUpstreamSessionStream = (
  scope: StageScope<GatewayServices>,
  body: Stream<OpenAIResponsesStreamEventEx, OperationStreamError>,
  options: {
    readonly backend: UpstreamResponsesStateBackend;
    readonly writeContext: UpstreamSessionWriteContext | null;
    readonly stripPreviousResponseId: boolean;
  },
): Stream<OpenAIResponsesStreamEventEx, OperationStreamError> => {
  const { backend, writeContext, stripPreviousResponseId } = options;
  return transformStream(scope, body, reader => (async function* () {
    try {
      for await (const item of reader) {
        if (!item.ok) {
          yield item;
          return;
        }
        if (writeContext !== null && item.value.type === 'response.completed') {
          const record = buildStoredRecord(writeContext, item.value.response, Date.now());
          if (record !== null) {
            await backend.upsert(record, writeContext.upstreamVersion);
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
  })());
};

// Maintains upstream OpenAI Responses prefix chains (`previous_response_id`)
// per `(upstream_id, api_key_id)` inside `openaiResponsesTarget`.
//
// Read and write are decoupled:
// - Read probes recent output boundaries whenever the upstream's
//   `supportsOpenAIResponsesPreviousResponse` returns true (including
//   `store: false` turns). On a pre-stream mismatch it cancels the delta
//   attempt, cascade-deletes ancestors, and retries once statelessly so both
//   attempts remain in the dump archive.
// - Write persists eligible turns when the upstream emits
//   `openaiResponses.storedRetentionSeconds`, `previous_response_id` was not
//   rejected as unsupported, and the stream completes with a replayable
//   boundary output and `response.store !== false`, awaiting persistence
//   before yielding `response.completed`.
export const manageOpenAIResponsesUpstreamSessionStage = defineStep({
  name: 'gateway:openai-responses:manage-upstream-session',
  services: service<GatewayServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<CanonicalOpenAIResponsesPayload>(),
      'inbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      payload: required<CanonicalOpenAIResponsesPayload>(),
    },
  },
  response: {
    needs: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
      'openaiResponses.storedRetentionSeconds': optional<number>(),
    },
    consumes: ['openaiResponses.storedRetentionSeconds'],
    provides: {
      response: required<ProtocolOperationResult<'openaiResponses'>>(),
    },
  },
  execute: async (req, scope) => {
    const registration = upstreamRegistry.get(req.upstream.kind);
    const backend: UpstreamResponsesStateBackend = scope.services.gatewayRepo.upstreamResponsesState;
    const apiKeyId = scope.services.auth.apiKey.id;
    const externalState = hasExternalStateReference(req.payload);

    const canRead = !externalState
      && req.payload.input.length > 0
      && (registration.supportsOpenAIResponsesPreviousResponse?.(req.upstream, req.model) ?? false);

    let seedHash: string | null = null;
    let scan: UpstreamResponsesPrefixScan | null = null;
    let matchedHit: UpstreamResponsesPrefixCandidate | null = null;
    let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
    let suppressWrite = false;

    if (canRead) {
      seedHash = computeSeedHash(registration, req.upstream, req.model, req['inbound.http.headers']);
      scan = scanOpenAIResponsesPrefixCandidates(seedHash, req.payload.input);
      if (scan.candidatesDesc.length > 0) {
        const match = await backend.lookupLongestPrefix(
          req.upstream.id,
          apiKeyId,
          scan.candidatesDesc.map(candidate => candidate.prefixHash),
          Date.now(),
        );
        if (match !== null) {
          const hit = scan.candidatesDesc.find(candidate => candidate.prefixHash === match.prefixHash);
          if (hit === undefined) {
            throw new Error(`Upstream responses state backend returned unmatched prefixHash "${match.prefixHash}"`);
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
              await backend.deleteAncestors(req.upstream.id, apiKeyId, match.prefixHash);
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

    const {
      'openaiResponses.storedRetentionSeconds': retentionSeconds,
      ...restRes
    } = finalRes;
    if (!finalRes.response.ok) {
      return restRes;
    }

    const injectedPreviousResponseId = matchedHit !== null;
    const shouldWrite = !suppressWrite
      && retentionSeconds !== undefined
      && !externalState
      && req.payload.truncation !== 'auto'
      && req.payload.background !== true;

    if (!injectedPreviousResponseId && !shouldWrite) {
      return restRes;
    }

    let writeContext: UpstreamSessionWriteContext | null = null;
    if (shouldWrite) {
      seedHash ??= computeSeedHash(registration, req.upstream, req.model, req['inbound.http.headers']);
      const afterInputHash = scan !== null
        ? advanceUpstreamResponsesPrefixHashMany(
            scan.hashAtHashedThrough,
            req.payload.input.slice(scan.hashedThroughIndex),
          )
        : advanceUpstreamResponsesPrefixHashMany(seedHash, req.payload.input);
      writeContext = {
        upstreamId: req.upstream.id,
        upstreamVersion: req.upstream.version,
        apiKeyId,
        seedHash,
        afterInputHash,
        parentPrefixHash: matchedHit?.prefixHash ?? null,
        inputHasCompactionTrigger: containsCompactionTrigger(req.payload.input),
        retentionSeconds,
      };
    }

    const { head, body } = finalRes.response.value;
    return {
      ...restRes,
      response: operationOk(head, wrapUpstreamSessionStream(scope, body, {
        backend,
        writeContext,
        stripPreviousResponseId: injectedPreviousResponseId,
      })),
    };
  },
});
