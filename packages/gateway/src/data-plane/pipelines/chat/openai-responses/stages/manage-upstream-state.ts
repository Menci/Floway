import type {
  StoredUpstreamResponsesState,
  UpstreamResponsesStateBackend,
} from '../../../../../repo/types.ts';
import type { GatewayServices } from '../../../common/index.ts';
import {
  advanceUpstreamResponsesPrefixHashMany,
  computeUpstreamResponsesExpiresAt,
  computeUpstreamResponsesPrefixSeed,
  findLastCompactionIndex,
  isOpenAIResponsesPreviousResponseMismatch,
  outputItemsToReplayableInputItems,
  scanOpenAIResponsesPrefixCandidates,
} from '../lib/upstream-state.ts';
import {
  defineStep,
  isStream,
  optional,
  required,
  service,
  transformStream,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import {
  isOpenAIResponsesOutputBoundaryItem,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type OpenAIResponsesResultEx,
} from '@floway-dev/protocols/openai-responses';
import {
  operationOk,
  upstreamRegistry,
  type ProtocolOperationResult,
  type UpstreamModel,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

interface SentWriteAnchor {
  // Hash of the input prefix already accounted for up to `trailingInputStart`.
  readonly prefixHash: string;
  // Trailing items sent after `prefixHash` that still need to be folded into
  // the stored hash once `response.completed` arrives.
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

const buildStoredRecord = (options: {
  readonly upstreamId: string;
  readonly apiKeyId: string;
  readonly seedHash: string;
  readonly anchor: SentWriteAnchor;
  readonly response: OpenAIResponsesResultEx;
  readonly retentionSeconds: number;
  readonly nowMs: number;
}): StoredUpstreamResponsesState | null => {
  const { upstreamId, apiKeyId, seedHash, anchor, response, retentionSeconds, nowMs } = options;
  if (response.store === false || typeof response.id !== 'string' || response.id.length === 0) {
    return null;
  }
  const outputItems = outputItemsToReplayableInputItems(response.output);
  if (outputItems.length === 0 || !isOpenAIResponsesOutputBoundaryItem(outputItems.at(-1)!)) {
    return null;
  }

  const lastCompactionIndex = findLastCompactionIndex(outputItems);
  let prefixHash: string;
  let parentPrefixHash: string | null;
  if (lastCompactionIndex >= 0) {
    // Inline compaction replaces server-side history with the post-compaction
    // suffix, starting a fresh chain root from the conversation seed.
    prefixHash = advanceUpstreamResponsesPrefixHashMany(seedHash, outputItems.slice(lastCompactionIndex));
    parentPrefixHash = null;
  } else {
    const afterInput = advanceUpstreamResponsesPrefixHashMany(anchor.prefixHash, anchor.trailingInput);
    prefixHash = advanceUpstreamResponsesPrefixHashMany(afterInput, outputItems);
    parentPrefixHash = anchor.parentPrefixHash;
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
//   `openaiResponses.storedRetentionSeconds` for this response and the stream
//   completes with `response.store !== false`, awaiting persistence before
//   yielding `response.completed`.
export const manageOpenAIResponsesUpstreamStateStage = defineStep({
  name: 'gateway:openai-responses:manage-upstream-state',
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
      seedHash ??= computeUpstreamResponsesPrefixSeed(req.model.upstreamModelId, req['inbound.http.headers']);
      return seedHash;
    };

    let scan: ReturnType<typeof scanOpenAIResponsesPrefixCandidates> | null = null;
    let finalRes: Awaited<ReturnType<typeof scope.next>> | null = null;
    let writeAnchor: SentWriteAnchor | null = null;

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
            if (
              !attempt1Res.response.ok
              && isOpenAIResponsesPreviousResponseMismatch(attempt1Res.response.error, registration)
            ) {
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
    if (
      !finalRes.response.ok
      || !isStream(finalRes.response.value.body)
      || retentionSeconds === undefined
      || retentionSeconds <= 0
      || !isWriteEligiblePayload(req.payload)
    ) {
      return restRes;
    }

    const resolvedSeedHash = getSeedHash();
    const resolvedAnchor: SentWriteAnchor = writeAnchor ?? {
      prefixHash: resolvedSeedHash,
      trailingInput: req.payload.input,
      parentPrefixHash: null,
    };

    const { head, body } = finalRes.response.value;
    const wrappedStream = transformStream(scope, body, reader => (async function* () {
      let persisted = false;
      try {
        for await (const item of reader) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (!persisted && item.value.type === 'response.completed') {
            persisted = true;
            const record = buildStoredRecord({
              upstreamId: req.upstream.id,
              apiKeyId,
              seedHash: resolvedSeedHash,
              anchor: resolvedAnchor,
              response: item.value.response,
              retentionSeconds,
              nowMs: Date.now(),
            });
            if (record !== null) {
              await backend.upsert(record);
            }
          }
          yield item;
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
