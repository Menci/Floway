import type { ProtocolOperationError } from '../ops.ts';
import type { TextValue } from '@floway-dev/json-shared';
import { isOpenAIErrorBody } from '@floway-dev/protocols/common';
import {
  advanceOpenAIResponsesCanonicalHistory,
  createOpenAIResponsesCanonicalHistoryCursor,
  createOpenAIResponsesCanonicalHistoryState,
  finalizeOpenAIResponsesCanonicalHistory,
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  toOpenAIResponsesInputItem,
  writeValueToHashStream,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
  type IncrementalByteHasher,
  type IncrementalHashCheckpoint,
  type OpenAIResponsesCanonicalHistoryState,
  type OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';

const UPSTREAM_RESPONSES_MAX_LOOKUP_CANDIDATES = 4;

export const UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN = 'floway:egress-prefix:v3';
const UPSTREAM_RESPONSES_REQUEST_PROPS_HASH_DOMAIN = 'floway:egress-request-props:v1';

// Request properties excluded when checking whether a WebSocket
// connection-local continuation (`previous_response_id`) can reuse the last
// response's request configuration. Mirrors Codex's property-mismatch check
// while skipping delivery-only and per-turn metadata fields.
// https://github.com/openai/codex/blob/bdf9511ddee7a8c9eeaa70f4510b1773ad9f33bd/codex-rs/core/src/client.rs#L525-L603
const REQUEST_PROPS_IGNORED_KEYS = new Set([
  'input',
  'previous_response_id',
  'stream',
  'stream_options',
  'background',
  'generate',
  'client_metadata',
  'access_programs',
  'request_country',
]);

// Hashes all request properties outside `REQUEST_PROPS_IGNORED_KEYS`
// (supporting `LazyText` in O(1) via precomputed blob digests) so
// connection-local L1 continuation resets cleanly when instructions, tools,
// reasoning, text format, or sampling knobs change.
export const computeOpenAIResponsesRequestPropsHash = (
  hasher: IncrementalByteHasher,
  payload: CanonicalOpenAIResponsesPayload<TextValue>,
): string => {
  const filtered: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (!REQUEST_PROPS_IGNORED_KEYS.has(key)) {
      filtered[key] = value;
    }
  }
  const stream = hasher.create();
  writeValueToHashStream(UPSTREAM_RESPONSES_REQUEST_PROPS_HASH_DOMAIN, stream);
  writeValueToHashStream(filtered, stream);
  return stream.finalize();
};

export type UpstreamResponsesPrefixState = OpenAIResponsesCanonicalHistoryState;

export const createUpstreamResponsesPrefixState = (
  seed: IncrementalHashCheckpoint,
): UpstreamResponsesPrefixState =>
  createOpenAIResponsesCanonicalHistoryState(seed);

export const advanceUpstreamResponsesPrefixStateMany = (
  hasher: IncrementalByteHasher,
  initialState: UpstreamResponsesPrefixState,
  items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): UpstreamResponsesPrefixState =>
  advanceOpenAIResponsesCanonicalHistory(hasher, initialState, items);

export const finalizeUpstreamResponsesPrefixHash = (
  hasher: IncrementalByteHasher,
  state: UpstreamResponsesPrefixState,
): string =>
  finalizeOpenAIResponsesCanonicalHistory(hasher, state);

// Seed the per-conversation prefix stream with the upstream-declared scope key
// and upstream model id so responses never cross upstream endpoint/account or
// model boundaries under the same caller scope.
export const computeUpstreamResponsesPrefixSeed = (
  hasher: IncrementalByteHasher,
  scopeKey: string,
  upstreamModelId: string,
): IncrementalHashCheckpoint => {
  const stream = hasher.create();
  writeValueToHashStream([UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN, scopeKey, upstreamModelId], stream);
  return stream.checkpoint();
};

export const advanceUpstreamResponsesPrefixHashMany = (
  hasher: IncrementalByteHasher,
  seed: IncrementalHashCheckpoint,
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
  hasher: IncrementalByteHasher,
  seed: IncrementalHashCheckpoint,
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

export const extractOpenAIResponsesErrorCode = (
  error: ProtocolOperationError<'openaiResponses'>,
): string | null => {
  if (error.kind !== 'protocol') return null;
  const code = isOpenAIErrorBody(error.error) ? error.error.error.code : error.error.code;
  return typeof code === 'string' && code.length > 0 ? code : null;
};
