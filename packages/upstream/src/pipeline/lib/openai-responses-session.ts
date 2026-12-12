import { sha256 } from '@noble/hashes/sha2.js';

import type { ProtocolOperationError } from '../ops.ts';
import {
  encodeBase64url,
  isJsonObject,
  isOpenAIErrorBody,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  toOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';

const UPSTREAM_RESPONSES_MAX_LOOKUP_CANDIDATES = 4;

const PREFIX_HASH_DOMAIN_TAG = 'floway:egress-prefix:v1';

const HASH_STRING_FLUSH_THRESHOLD = 8 * 1024;
const HASH_ENCODE_SCRATCH = new Uint8Array(16 * 1024);
const JSON_STRING_ESCAPE_CHUNK_CHARS = 32 * 1024;
const textEncoder = new TextEncoder();

// Strings without quotes, backslashes, ASCII control chars, or UTF-16 surrogates
// need no JSON escaping and can be framed directly without copying multi-MB values.
const NEEDS_JSON_ESCAPE_PATTERN = /[\\"\u0000-\u001f\ud800-\udfff]/;

const writeJsonString = (value: string, write: (chunk: string) => void): void => {
  if (!NEEDS_JSON_ESCAPE_PATTERN.test(value)) {
    if (value.length < HASH_STRING_FLUSH_THRESHOLD) {
      write(`"${value}"`);
    } else {
      write('"');
      write(value);
      write('"');
    }
    return;
  }
  if (value.length < JSON_STRING_ESCAPE_CHUNK_CHARS) {
    write(JSON.stringify(value));
    return;
  }
  write('"');
  for (let offset = 0; offset < value.length;) {
    let end = Math.min(value.length, offset + JSON_STRING_ESCAPE_CHUNK_CHARS);
    if (end < value.length) {
      const lastCode = value.charCodeAt(end - 1);
      const nextCode = value.charCodeAt(end);
      if (lastCode >= 0xd800 && lastCode <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        end += 1;
      }
    }
    const escaped = JSON.stringify(value.slice(offset, end));
    write(escaped.slice(1, -1));
    offset = end;
  }
  write('"');
};

const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

// Streams deterministic key-sorted JSON directly from normalized JS values
// without allocating recursive cloned objects or generator frames.
const writeCanonicalJson = (value: unknown, write: (chunk: string) => void): void => {
  if (typeof value === 'string') {
    writeJsonString(value, write);
    return;
  }
  if (typeof value === 'number') {
    write(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (typeof value === 'boolean') {
    write(value ? 'true' : 'false');
    return;
  }
  if (value === null || typeof value !== 'object') {
    write('null');
    return;
  }
  if (Array.isArray(value)) {
    write('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) write(',');
      const entry = value[index];
      if (isJsonOmittedValue(entry)) {
        write('null');
      } else {
        writeCanonicalJson(entry, write);
      }
    }
    write(']');
    return;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  write('{');
  let first = true;
  for (const key of keys) {
    const entry = obj[key];
    if (isJsonOmittedValue(entry)) continue;
    if (!first) write(',');
    first = false;
    writeJsonString(key, write);
    write(':');
    writeCanonicalJson(entry, write);
  }
  write('}');
};

const stringifyCanonicalJson = (value: unknown): string => {
  let out = '';
  writeCanonicalJson(value, chunk => {
    out += chunk;
  });
  return out;
};

const feedUtf8ToHash = (hash: ReturnType<typeof sha256.create>, text: string): void => {
  let offset = 0;
  while (offset < text.length) {
    const { read, written } = textEncoder.encodeInto(
      offset === 0 ? text : text.slice(offset),
      HASH_ENCODE_SCRATCH,
    );
    if (written > 0) hash.update(HASH_ENCODE_SCRATCH.subarray(0, written));
    offset += read;
  }
};

const sha256Base64url = (value: unknown): string => {
  const hash = sha256.create();
  let buffered = '';
  const write = (chunk: string): void => {
    if (chunk.length >= HASH_STRING_FLUSH_THRESHOLD) {
      if (buffered.length > 0) {
        feedUtf8ToHash(hash, buffered);
        buffered = '';
      }
      feedUtf8ToHash(hash, chunk);
      return;
    }
    buffered += chunk;
    if (buffered.length >= HASH_STRING_FLUSH_THRESHOLD) {
      feedUtf8ToHash(hash, buffered);
      buffered = '';
    }
  };
  writeCanonicalJson(value, write);
  if (buffered.length > 0) {
    feedUtf8ToHash(hash, buffered);
  }
  return encodeBase64url(hash.digest());
};

// Wrap parsed vs unparseable upstream-emitted JSON strings in disjoint objects
// so semantically identical JSON re-serialized with different whitespace or key
// order converges without colliding with raw invalid JSON strings.
const canonicalizeStringifiedJson = (raw: string): Record<string, unknown> => {
  try {
    return { parsed: JSON.parse(raw) };
  } catch {
    return { raw };
  }
};

type PureTextPart =
  | { readonly type: 'output_text' | 'input_text'; readonly field: 'text'; readonly value: string }
  | { readonly type: 'refusal'; readonly field: 'refusal'; readonly value: string };

const extractPureTextPart = (part: unknown): PureTextPart | null => {
  if (!isJsonObject(part) || Object.keys(part).length !== 2) return null;
  if ((part.type === 'output_text' || part.type === 'input_text') && typeof part.text === 'string') {
    return { type: part.type, field: 'text', value: part.text };
  }
  if (part.type === 'refusal' && typeof part.refusal === 'string') {
    return { type: 'refusal', field: 'refusal', value: part.refusal };
  }
  return null;
};

const makePureTextPart = (part: PureTextPart): Record<string, unknown> => (
  part.field === 'text'
    ? { text: part.value, type: part.type }
    : { refusal: part.value, type: 'refusal' }
);

const deleteOwnUndefined = (record: Record<string, unknown>): void => {
  for (const key in record) {
    if (record[key] === undefined) {
      delete record[key];
    }
  }
};

const normalizeContentPart = (
  part: unknown,
  isAssistant: boolean,
): unknown => {
  if (!isJsonObject(part)) return part;
  const next: Record<string, unknown> = { ...part };

  delete next.id;
  delete next.created_at;
  delete next.created_by;
  delete next.incomplete_details;
  if (next.status === 'completed') {
    delete next.status;
  }

  // Match `normalizeAssistantInputText`: assistant `input_text` emitted by some
  // upstreams is normalized to `output_text` before replay.
  if (isAssistant && next.type === 'input_text') {
    next.type = 'output_text';
  }

  const effectiveType = next.type;
  if (effectiveType === 'output_text') {
    delete next.parsed;
    delete next.logprobs;
    delete next.annotations;
  } else if (effectiveType === 'refusal') {
    delete next.parsed;
  } else if (effectiveType === 'input_image') {
    // OpenAI treats omitted, null, and `'auto'` as equivalent defaults for `detail`.
    if (next.detail === null || next.detail === 'auto') {
      delete next.detail;
    }
  }

  deleteOwnUndefined(next);
  return next;
};

const pushCoalescedContentPart = (coalesced: unknown[], part: unknown): void => {
  const pure = extractPureTextPart(part);
  if (pure === null) {
    coalesced.push(part);
    return;
  }
  if (pure.value === '') return;
  const prev = coalesced.at(-1);
  const prevPure = prev === undefined ? null : extractPureTextPart(prev);
  if (prevPure !== null && prevPure.type === pure.type) {
    coalesced[coalesced.length - 1] = makePureTextPart({
      ...pure,
      value: prevPure.value + pure.value,
    });
  } else {
    coalesced.push(makePureTextPart(pure));
  }
};

// Coalesce adjacent plain text parts of the same type and drop empty plain text
// parts while preserving non-text parts and parts carrying extra keys such as
// `prompt_cache_breakpoint`.
const normalizeAndCoalesceContentParts = (
  parts: readonly unknown[],
  isAssistant: boolean,
): unknown[] => {
  const coalesced: unknown[] = [];
  for (const rawPart of parts) {
    pushCoalescedContentPart(coalesced, normalizeContentPart(rawPart, isAssistant));
  }
  return coalesced;
};

// Fingerprint-only item canonicalization (never sent upstream):
// - Skips `reasoning` items (`null`) so clients and cross-protocol translators
//   that omit reasoning items still match stored upstream sessions.
// - Strips ephemeral envelope/output-only metadata across all non-reference
//   items, normalizes `function_call.arguments` as semantic JSON, and folds
//   adjacent plain text content parts without recursively cloning nested trees.
export const canonicalizeOpenAIResponsesInputItem = (
  item: CanonicalOpenAIResponsesInputItem,
): unknown | null => {
  if (item.type === 'reasoning') return null;

  const record: Record<string, unknown> = { ...(item as unknown as Record<string, unknown>) };
  const type = item.type;

  delete record.created_at;
  delete record.created_by;
  delete record.incomplete_details;
  if (type !== 'item_reference') {
    delete record.id;
  }
  if (record.status === 'completed') {
    delete record.status;
  }

  if (type === 'message') {
    const isAssistant = record.role === 'assistant';
    delete record.phase;
    if (typeof record.content === 'string') {
      record.content = record.content === ''
        ? []
        : [{ text: record.content, type: isAssistant ? 'output_text' : 'input_text' }];
    } else if (Array.isArray(record.content)) {
      record.content = normalizeAndCoalesceContentParts(record.content, isAssistant);
    }
  } else if (type === 'web_search_call') {
    // `web_search_call.results` is output-only (rejected on input replay).
    delete record.results;
  } else if (type === 'file_search_call') {
    if (record.results === null) {
      delete record.results;
    }
  } else if (type === 'code_interpreter_call') {
    if (record.outputs === null) {
      delete record.outputs;
    }
  } else if (type === 'function_call') {
    delete record.parsed_arguments;
    // `nullOpenAIResponsesUnresolvedFunctionCallNamespace` sets explicit `null`
    // for default-namespace calls during replay; treat absent and `null` alike.
    if (record.namespace === null) {
      delete record.namespace;
    }
    if (record.caller === null) {
      delete record.caller;
    }
    if (typeof record.arguments === 'string') {
      record.arguments = canonicalizeStringifiedJson(record.arguments);
    }
  } else if (type === 'custom_tool_call') {
    if (record.namespace === null) {
      delete record.namespace;
    }
    if (record.caller === null) {
      delete record.caller;
    }
  } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
    if (record.caller === null) {
      delete record.caller;
    }
    if (Array.isArray(record.output)) {
      record.output = normalizeAndCoalesceContentParts(record.output, false);
    }
  } else if (type === 'shell_call_output' && Array.isArray(record.output)) {
    record.output = record.output.map(entry => {
      if (!isJsonObject(entry) || !('created_by' in entry)) return entry;
      const { created_by: _createdBy, ...rest } = entry;
      return rest;
    });
  }

  deleteOwnUndefined(record);
  return record;
};

interface CanonicalAssistantMessage extends Record<string, unknown> {
  readonly type: 'message';
  readonly role: 'assistant';
  readonly content: readonly unknown[];
}

const isCanonicalAssistantMessage = (value: unknown): value is CanonicalAssistantMessage =>
  isJsonObject(value)
  && value.type === 'message'
  && value.role === 'assistant'
  && Array.isArray(value.content);

const canMergeAssistantMessages = (
  left: CanonicalAssistantMessage,
  right: CanonicalAssistantMessage,
): boolean => {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length === 3 && rightKeys.length === 3) return true;
  if (leftKeys.length !== rightKeys.length) return false;
  return stringifyCanonicalJson({ ...left, content: null }) === stringifyCanonicalJson({ ...right, content: null });
};

const mergeAssistantMessages = (
  left: CanonicalAssistantMessage,
  right: CanonicalAssistantMessage,
): CanonicalAssistantMessage => {
  const merged: unknown[] = [];
  for (const part of left.content) pushCoalescedContentPart(merged, part);
  for (const part of right.content) pushCoalescedContentPart(merged, part);
  return { ...left, content: merged };
};

// Incremental Merkle chain state that buffers a trailing canonical assistant
// message so adjacent assistant messages (including across skipped `reasoning`
// items or across a turn boundary) fold associatively into a single leaf.
export interface UpstreamResponsesPrefixState {
  readonly sealedHash: string;
  readonly pendingAssistantMessage: CanonicalAssistantMessage | null;
}

export const createUpstreamResponsesPrefixState = (
  seedHash: string,
): UpstreamResponsesPrefixState => ({
  sealedHash: seedHash,
  pendingAssistantMessage: null,
});

const flushUpstreamResponsesPrefixState = (
  state: UpstreamResponsesPrefixState,
): UpstreamResponsesPrefixState => (
  state.pendingAssistantMessage === null
    ? state
    : {
        sealedHash: sha256Base64url([state.sealedHash, state.pendingAssistantMessage]),
        pendingAssistantMessage: null,
      }
);

const advanceUpstreamResponsesPrefixState = (
  state: UpstreamResponsesPrefixState,
  item: CanonicalOpenAIResponsesInputItem,
): UpstreamResponsesPrefixState => {
  const canonical = canonicalizeOpenAIResponsesInputItem(item);
  if (canonical === null) return state;

  if (isCanonicalAssistantMessage(canonical)) {
    if (
      state.pendingAssistantMessage !== null
      && canMergeAssistantMessages(state.pendingAssistantMessage, canonical)
    ) {
      return {
        sealedHash: state.sealedHash,
        pendingAssistantMessage: mergeAssistantMessages(state.pendingAssistantMessage, canonical),
      };
    }
    const flushed = flushUpstreamResponsesPrefixState(state);
    return {
      sealedHash: flushed.sealedHash,
      pendingAssistantMessage: canonical,
    };
  }

  const flushed = flushUpstreamResponsesPrefixState(state);
  return {
    sealedHash: sha256Base64url([flushed.sealedHash, canonical]),
    pendingAssistantMessage: null,
  };
};

export const advanceUpstreamResponsesPrefixStateMany = (
  initialState: UpstreamResponsesPrefixState,
  items: readonly CanonicalOpenAIResponsesInputItem[],
): UpstreamResponsesPrefixState => {
  let current = initialState;
  for (const item of items) {
    current = advanceUpstreamResponsesPrefixState(current, item);
  }
  return current;
};

export const finalizeUpstreamResponsesPrefixHash = (
  state: UpstreamResponsesPrefixState,
): string => flushUpstreamResponsesPrefixState(state).sealedHash;

// Seed the per-conversation Merkle chain with the upstream model id and
// upstream-declared scoping headers so responses never cross model or tenant
// boundaries under the same caller scope.
export const computeUpstreamResponsesPrefixSeed = (
  upstreamModelId: string,
  scopeHeaders: readonly (readonly [string, string])[],
): string => sha256Base64url([PREFIX_HASH_DOMAIN_TAG, upstreamModelId, scopeHeaders]);

export const advanceUpstreamResponsesPrefixHashMany = (
  initialHash: string,
  items: readonly CanonicalOpenAIResponsesInputItem[],
): string =>
  finalizeUpstreamResponsesPrefixHash(
    advanceUpstreamResponsesPrefixStateMany(createUpstreamResponsesPrefixState(initialHash), items),
  );

export interface UpstreamResponsesPrefixCandidate {
  readonly splitIndex: number;
  readonly prefixHash: string;
}

export interface UpstreamResponsesPrefixScan {
  readonly candidatesDesc: readonly UpstreamResponsesPrefixCandidate[];
  readonly hashedThroughIndex: number;
  // Checkpoint state at `hashedThroughIndex` (`createUpstreamResponsesPrefixState(seedHash)`
  // when `0`), reused on write so `input[0..hashedThroughIndex - 1]` is never hashed twice.
  readonly stateAtHashedThrough: UpstreamResponsesPrefixState;
}

const findOpenAIResponsesBoundaryIndices = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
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
  seedHash: string,
  input: readonly CanonicalOpenAIResponsesInputItem[],
): UpstreamResponsesPrefixScan => {
  const initialState = createUpstreamResponsesPrefixState(seedHash);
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
  let currentState = initialState;
  for (let index = 0; index < maxSplit; index++) {
    currentState = advanceUpstreamResponsesPrefixState(currentState, input[index]!);
    const nextLength = index + 1;
    if (boundarySet.has(nextLength)) {
      // `input[nextLength]` is guaranteed non-boundary (neither assistant
      // message nor reasoning), so flushing here is exact and avoids re-hashing
      // the trailing assistant message on the next item.
      currentState = flushUpstreamResponsesPrefixState(currentState);
      candidatesAsc.push({ splitIndex: nextLength, prefixHash: currentState.sealedHash });
    }
  }

  return {
    candidatesDesc: candidatesAsc.toReversed(),
    hashedThroughIndex: maxSplit,
    stateAtHashedThrough: currentState,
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
  items: readonly CanonicalOpenAIResponsesInputItem[],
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
