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
} from '../lib/upstream-session.ts';
import {
  defineStep,
  isStream,
  ok,
  optional,
  required,
  service,
  transformStream,
  type HttpHeaders,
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
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

interface SentWriteAnchor {
  // Hash of the input prefix already accounted for up to `trailingInput`.
  readonly prefixHash: string;
  // Trailing items sent after `prefixHash`, eagerly folded into a scalar hash
  // before entering `transformStream` so `req.payload` stays GC-eligible.
  readonly trailingInput: readonly CanonicalOpenAIResponsesInputItem[];
  // `parent_prefix_hash` for the new row (`null` for stateless/full requests).
  readonly parentPrefixHash: string | null;
}

const hasExternalStateReference = (payload: CanonicalOpenAIResponsesPayload): boolean =>
  (typeof payload.previous_response_id === 'string' && payload.previous_response_id.length > 0)
  || payload.conversation !== undefined && payload.conversation !== null
  || payload.prompt !== undefined && payload.prompt !== null;

const isWriteEligiblePayload = (payload: CanonicalOpenAIResponsesPayload): boolean =>
  !hasExternalStateReference(payload)
  && payload.truncation !== 'auto'
  && payload.background !== true;

// Strip upstream-echoed `previous_response_id` on turns where this stage
// injected it so downstream `completeResponseResource` falls through to the
// client's own `previous_response_id` (null for stateless clients, gateway ID
// for ingress-stateful clients) rather than leaking an internal upstream ID.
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

const buildStoredRecord = (options: {
  readonly upstreamId: string;
  readonly apiKeyId: string;
  readonly seedHash: string;
  readonly afterInputHash: string;
  readonly parentPrefixHash: string | null;
  readonly inputHasCompactionTrigger: boolean;
  readonly response: OpenAIResponsesResultEx;
  readonly retentionSeconds: number;
  readonly nowMs: number;
}): StoredUpstreamResponsesState | null => {
  const {
    upstreamId,
    apiKeyId,
    seedHash,
    afterInputHash,
    parentPrefixHash: anchorParentPrefixHash,
    inputHasCompactionTrigger,
    response,
    retentionSeconds,
    nowMs,
  } = options;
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
    // Only persist a compaction root when every item preceding the final
    // compaction item is a retained user message or compaction item, hashing
    // the full `outputItems` so retained user context is never sliced off.
    if (!outputItems.slice(0, lastCompactionIndex).every(isRetainedCompactionPrefixItem)) {
      return null;
    }
    prefixHash = advanceUpstreamResponsesPrefixHashMany(seedHash, outputItems);
    parentPrefixHash = null;
  } else {
    // `compaction_trigger` is an ephemeral control item never replayed in
    // subsequent turns; skip persisting when upstream emitted no compaction.
    if (inputHasCompactionTrigger) return null;
    prefixHash = advanceUpstreamResponsesPrefixHashMany(afterInputHash, outputItems);
    parentPrefixHash = anchorParentPrefixHash;
  }

  return {
    upstreamId,
    apiKeyId,
    prefixHash,
    responseId: response.id,
    parentPrefixHash,
    expiresAt: computeUpstreamResponsesExpiresAt(nowMs, retentionSeconds),
  };
};

// Maintains upstream OpenAI Responses prefix chains (`previous_response_id`)
// per `(upstream_id, api_key_id)` inside `openaiResponsesTarget`.
//
// Read and write are decoupled:
// - Read probes the last 4 assistant/compaction turn boundaries whenever the
//   upstream declares `supportsOpenAIResponsesPreviousResponse`, even if the
//   current turn sets `store: false`. On a pre-stream mismatch error it cancels
//   the delta attempt, cascades ancestor deletion, and retries once with the
//   full stateless payload while preserving both attempts in the dump archive.
// - Write activates strictly when the upstream pipeline emitted a positive
//   `openaiResponses.storedRetentionSeconds` for this response, the upstream
//   did not reject `previous_response_id` as unsupported, and the stream
//   completes with `response.store !== false`, awaiting persistence before
//   yielding `response.completed`.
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
    const getSeedHash = (): string => {
      if (seedHash === null) {
        const scopeHeaders = registration.getOpenAIResponsesStateScopeHeaders?.(
          req.upstream,
          req['inbound.http.headers'],
        ) ?? [];
        seedHash = computeUpstreamResponsesPrefixSeed(req.model.upstreamModelId, scopeHeaders);
      }
      return seedHash;
    };

    let scan: ReturnType<typeof scanOpenAIResponsesPrefixCandidates> | null = null;
    let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
    let writeAnchor: SentWriteAnchor | null = null;
    let injectedPreviousResponseId = false;
    let suppressWrite = false;

    if (canRead) {
      scan = scanOpenAIResponsesPrefixCandidates(getSeedHash(), req.payload.input);
      if (scan.candidatesDesc.length > 0) {
        const match = await backend.lookupLongestPrefix(
          req.upstream.id,
          apiKeyId,
          scan.candidatesDesc.map(candidate => candidate.prefixHash),
          Date.now(),
        );
        if (match !== null) {
          const hit = scan.candidatesDesc.find(candidate => candidate.prefixHash === match.prefixHash);
          if (hit !== undefined) {
            const deltaInput = req.payload.input.slice(hit.splitIndex);
            const deltaReq = {
              ...req,
              payload: {
                ...req.payload,
                previous_response_id: match.responseId,
                input: deltaInput,
              },
            };
            const attempt1Call = scope.next(deltaReq);
            const attempt1Res = await attempt1Call;
            if (!attempt1Res.response.ok) {
              const mismatch = classifyOpenAIResponsesPreviousResponseMismatch(
                attempt1Res.response.error,
                registration,
              );
              if (mismatch !== 'none') {
                if (mismatch === 'unsupported') suppressWrite = true;
                scope.cancel(attempt1Call);
                await backend.deleteAncestors(req.upstream.id, apiKeyId, match.prefixHash);
                finalRes = await scope.next(req);
                writeAnchor = {
                  prefixHash: scan.hashAtHashedThrough,
                  trailingInput: req.payload.input.slice(scan.hashedThroughIndex),
                  parentPrefixHash: null,
                };
              } else {
                finalRes = attempt1Res;
              }
            } else {
              finalRes = attempt1Res;
              injectedPreviousResponseId = true;
              writeAnchor = {
                prefixHash: hit.prefixHash,
                trailingInput: deltaInput,
                parentPrefixHash: hit.prefixHash,
              };
            }
          }
        }
      }
    }

    if (finalRes === null) {
      finalRes = await scope.next(req);
      writeAnchor = scan !== null
        ? {
            prefixHash: scan.hashAtHashedThrough,
            trailingInput: req.payload.input.slice(scan.hashedThroughIndex),
            parentPrefixHash: null,
          }
        : null;
    }

    const {
      'openaiResponses.storedRetentionSeconds': retentionSeconds,
      ...restRes
    } = finalRes;
    if (!finalRes.response.ok || !isStream(finalRes.response.value.body)) {
      return restRes;
    }

    const shouldWrite = !suppressWrite
      && retentionSeconds !== undefined
      && retentionSeconds > 0
      && isWriteEligiblePayload(req.payload);

    if (!injectedPreviousResponseId && !shouldWrite) {
      return restRes;
    }

    // Extract only scalar values before creating the stream wrapper so
    // `req.payload` (including large attachments) is eligible for GC on return.
    const upstreamId = req.upstream.id;
    const upstreamVersion = req.upstream.version;
    let resolvedSeedHash = '';
    let afterInputHash = '';
    let parentPrefixHash: string | null = null;
    let inputHasCompactionTrigger = false;
    const resolvedRetentionSeconds = shouldWrite ? retentionSeconds : 0;

    if (shouldWrite) {
      resolvedSeedHash = getSeedHash();
      const resolvedAnchor: SentWriteAnchor = writeAnchor ?? {
        prefixHash: resolvedSeedHash,
        trailingInput: req.payload.input,
        parentPrefixHash: null,
      };
      afterInputHash = advanceUpstreamResponsesPrefixHashMany(
        resolvedAnchor.prefixHash,
        resolvedAnchor.trailingInput,
      );
      parentPrefixHash = resolvedAnchor.parentPrefixHash;
      inputHasCompactionTrigger = containsCompactionTrigger(req.payload.input);
    }

    const { head, body } = finalRes.response.value;
    const wrappedStream = transformStream(scope, body, reader => (async function* () {
      let persisted = false;
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (shouldWrite && !persisted && item.value.type === 'response.completed') {
            persisted = true;
            const record = buildStoredRecord({
              upstreamId,
              apiKeyId,
              seedHash: resolvedSeedHash,
              afterInputHash,
              parentPrefixHash,
              inputHasCompactionTrigger,
              response: item.value.response,
              retentionSeconds: resolvedRetentionSeconds,
              nowMs: Date.now(),
            });
            if (record !== null) {
              await backend.upsert(record, upstreamVersion);
            }
          }
          if (injectedPreviousResponseId) {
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

    return {
      ...restRes,
      response: operationOk(head, wrappedStream),
    };
  },
});
