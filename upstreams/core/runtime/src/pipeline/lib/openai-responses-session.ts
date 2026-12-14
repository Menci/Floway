import type { ProtocolOperationError } from '../ops.ts';
import {
  isOpenAIErrorBody,
  writeCanonicalJson,
  type IncrementalJsonHashCheckpoint,
  type IncrementalJsonHasher,
  type TextValue,
} from '@floway-dev/protocols/common';
import {
  OPENAI_RESPONSES_HISTORY_RECORD_DELIMITER,
  advanceOpenAIResponsesCanonicalHistory,
  createOpenAIResponsesCanonicalHistoryCursor,
  createOpenAIResponsesCanonicalHistoryState,
  finalizeOpenAIResponsesCanonicalHistory,
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  toOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesCanonicalHistoryState,
  type OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';

const UPSTREAM_RESPONSES_MAX_LOOKUP_CANDIDATES = 4;

export const UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN = 'floway:egress-prefix:v2';

export type UpstreamResponsesPrefixState = OpenAIResponsesCanonicalHistoryState;

export const createUpstreamResponsesPrefixState = (
  seed: IncrementalJsonHashCheckpoint,
): UpstreamResponsesPrefixState =>
  createOpenAIResponsesCanonicalHistoryState(seed);

export const advanceUpstreamResponsesPrefixStateMany = (
  hasher: IncrementalJsonHasher,
  initialState: UpstreamResponsesPrefixState,
  items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): UpstreamResponsesPrefixState =>
  advanceOpenAIResponsesCanonicalHistory(hasher, initialState, items);

export const finalizeUpstreamResponsesPrefixHash = (
  hasher: IncrementalJsonHasher,
  state: UpstreamResponsesPrefixState,
): string =>
  finalizeOpenAIResponsesCanonicalHistory(hasher, state);

// Seed the per-conversation prefix stream with the upstream-declared scope key
// and upstream model id so responses never cross upstream endpoint/account or
// model boundaries under the same caller scope.
export const computeUpstreamResponsesPrefixSeed = (
  hasher: IncrementalJsonHasher,
  scopeKey: string,
  upstreamModelId: string,
): IncrementalJsonHashCheckpoint => {
  const stream = hasher.create();
  writeCanonicalJson([UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN, scopeKey, upstreamModelId], stream);
  stream.writeText(OPENAI_RESPONSES_HISTORY_RECORD_DELIMITER);
  return stream.checkpoint();
};

export const advanceUpstreamResponsesPrefixHashMany = (
  hasher: IncrementalJsonHasher,
  seed: IncrementalJsonHashCheckpoint,
  items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): string =>
  finalizeUpstreamResponsesPrefixHash(
    hasher,
    advanceUpstreamResponsesPrefixStateMany(hasher, createUpstreamResponsesPrefixState(seed), items),
  );

export interface UpstreamResponsesPrefixCandidate {
  readonly splitIndex: number;
  readonly prefixHash: string;
}

export interface UpstreamResponsesPrefixScan {
  readonly candidatesDesc: readonly UpstreamResponsesPrefixCandidate[];
  readonly hashedThroughIndex: number;
  // Checkpoint state at `hashedThroughIndex` (`createUpstreamResponsesPrefixState(seed)`
  // when `0`), reused on write so `input[0..hashedThroughIndex - 1]` is never hashed twice.
  readonly stateAtHashedThrough: UpstreamResponsesPrefixState;
}

const findOpenAIResponsesBoundaryIndices = (
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): number[] => {
  const boundaries: number[] = [];
  let sawNonReasoningInRun = false;
  for (let index = 0; index < input.length; index++) {
    const item = input[index]!;
    if (isOpenAIResponsesOutputBoundaryItem(item)) {
      if (item.type !== 'reasoning') sawNonReasoningInRun = true;
    } else {
      if (index > 0 && sawNonReasoningInRun) {
        boundaries.push(index);
      }
      sawNonReasoningInRun = false;
    }
  }
  return boundaries.length <= UPSTREAM_RESPONSES_MAX_LOOKUP_CANDIDATES
    ? boundaries
    : boundaries.slice(boundaries.length - UPSTREAM_RESPONSES_MAX_LOOKUP_CANDIDATES);
};

// Hash only up to the last candidate boundary so the trailing delta is
// deferred past lookup and skipped on upstream failure or non-persisted turns.
export const scanOpenAIResponsesPrefixCandidates = (
  hasher: IncrementalJsonHasher,
  seed: IncrementalJsonHashCheckpoint,
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): UpstreamResponsesPrefixScan => {
  const initialState = createUpstreamResponsesPrefixState(seed);
  const boundariesAsc = findOpenAIResponsesBoundaryIndices(input);
  if (boundariesAsc.length === 0) {
    return {
      candidatesDesc: [],
      hashedThroughIndex: 0,
      stateAtHashedThrough: initialState,
    };
  }

  const maxSplit = boundariesAsc.at(-1)!;
  const boundarySet = new Set(boundariesAsc);
  const candidatesAsc: UpstreamResponsesPrefixCandidate[] = [];
  const cursor = createOpenAIResponsesCanonicalHistoryCursor(hasher, initialState);
  for (let index = 0; index < maxSplit; index++) {
    cursor.feed(input[index]!);
    const nextLength = index + 1;
    if (boundarySet.has(nextLength)) {
      // `input[nextLength]` is guaranteed non-boundary (neither assistant
      // message nor reasoning), so flushing here is exact and avoids re-hashing
      // the trailing assistant message on the next item.
      candidatesAsc.push({
        splitIndex: nextLength,
        prefixHash: cursor.flushAndFinalize(),
      });
    }
  }

  return {
    candidatesDesc: candidatesAsc.toReversed(),
    hashedThroughIndex: maxSplit,
    stateAtHashedThrough: cursor.state(),
  };
};

// Fail closed (`null`) if any output item cannot be replayed so stored hashes
// stay aligned with client replayable history.
export const outputItemsToReplayableInputItems = (
  output: readonly OpenAIResponsesOutputItemEx[],
): CanonicalOpenAIResponsesInputItem[] | null => {
  const items: CanonicalOpenAIResponsesInputItem[] = [];
  for (const item of output) {
    const replayable = toOpenAIResponsesInputItem(item);
    if (replayable === null) return null;
    items.push(replayable);
  }
  return items;
};

export const findLastCompactionIndex = (
  items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): number => {
  for (let index = items.length - 1; index >= 0; index--) {
    if (isOpenAIResponsesCompactionItem(items[index]!)) return index;
  }
  return -1;
};

export const computeUpstreamResponsesExpiresAt = (
  nowMs: number,
  retentionSeconds: number,
): number => {
  const ttlMs = retentionSeconds * 1000;
  // Reserve a safety margin so clock skew and transit latency do not cause
  // lookups just past upstream expiry.
  const skewMarginMs = Math.min(60_000, Math.floor(ttlMs * 0.1));
  return nowMs + ttlMs - skewMarginMs;
};

type PreviousResponseMismatchKind = 'none' | 'not_found' | 'unsupported';

const PREVIOUS_RESPONSE_MENTION_PATTERN = /\b(previous_response_id|previous response)\b/i;
const UNSUPPORTED_MESSAGE_PATTERN = /\b(unsupported|not supported)\b/i;
const PREVIOUS_RESPONSE_MISMATCH_KEYWORD_PATTERN =
  /\b(not found|does not exist|invalid|expired|unknown|cannot be used|cannot be resolved)\b/i;
const NOT_FOUND_WITH_RESPONSE_REF_PATTERN = /\bresponse\b.*\bnot found\b/i;
const RESPONSE_REF_HINT_PATTERN = /\bresp_|previous/i;

// Classifies pre-stream `previous_response_id` errors, distinguishing
// stale/expired references (`not_found`) from upstreams rejecting the feature
// (`unsupported`) so the stage suppresses re-seeding on later turns.
export const classifyOpenAIResponsesPreviousResponseMismatch = (
  error: ProtocolOperationError<'openaiResponses'>,
): PreviousResponseMismatchKind => {
  if (error.kind !== 'protocol') return 'none';
  const status = error.head.status;
  if (status !== 400 && status !== 404) return 'none';

  const { code, param, message } = isOpenAIErrorBody(error.error) ? error.error.error : error.error;
  const mentionsPreviousResponse = param === 'previous_response_id'
    || PREVIOUS_RESPONSE_MENTION_PATTERN.test(message);

  if (
    mentionsPreviousResponse
    && (code === 'unsupported_parameter' || UNSUPPORTED_MESSAGE_PATTERN.test(message))
  ) {
    return 'unsupported';
  }
  if (code === 'previous_response_not_found') return 'not_found';
  if (param === 'previous_response_id') return 'not_found';
  if (mentionsPreviousResponse && PREVIOUS_RESPONSE_MISMATCH_KEYWORD_PATTERN.test(message)) {
    return 'not_found';
  }
  if (NOT_FOUND_WITH_RESPONSE_REF_PATTERN.test(message) && RESPONSE_REF_HINT_PATTERN.test(message)) {
    return 'not_found';
  }
  return 'none';
};
