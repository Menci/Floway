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

const writeCanonicalObject = (
  obj: Readonly<Record<string, unknown>>,
  write: (chunk: string) => void,
  keepKey?: (key: string, value: unknown) => boolean,
  writeValue?: (key: string, value: unknown, write: (chunk: string) => void) => void,
): void => {
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  write('{');
  let first = true;
  for (const key of keys) {
    const entry = obj[key];
    if (isJsonOmittedValue(entry)) continue;
    if (keepKey !== undefined && !keepKey(key, entry)) continue;
    if (!first) write(',');
    first = false;
    writeJsonString(key, write);
    write(':');
    if (writeValue !== undefined) {
      writeValue(key, entry, write);
    } else {
      writeCanonicalJson(entry, write);
    }
  }
  write('}');
};

// Streams deterministic key-sorted JSON directly from immutable JS values
// without allocating cloned objects, mutating keys, or creating generator frames.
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
  writeCanonicalObject(value as Readonly<Record<string, unknown>>, write);
};

const stringifyWith = (emit: (write: (chunk: string) => void) => void): string => {
  let out = '';
  emit(chunk => {
    out += chunk;
  });
  return out;
};

const stringifyCanonicalJson = (value: unknown): string =>
  stringifyWith(write => writeCanonicalJson(value, write));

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

const sha256Base64urlWith = (emit: (write: (chunk: string) => void) => void): string => {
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
  emit(write);
  if (buffered.length > 0) {
    feedUtf8ToHash(hash, buffered);
  }
  return encodeBase64url(hash.digest());
};

const sha256Base64url = (value: unknown): string =>
  sha256Base64urlWith(write => writeCanonicalJson(value, write));

const hashMerkleStep = (
  sealedHash: string,
  writeLeaf: (write: (chunk: string) => void) => void,
): string =>
  sha256Base64urlWith(write => {
    write('[');
    writeJsonString(sealedHash, write);
    write(',');
    writeLeaf(write);
    write(']');
  });

// Wrap parsed vs unparseable upstream-emitted JSON strings in disjoint objects
// so semantically identical JSON re-serialized with different whitespace or key
// order converges without colliding with raw invalid JSON strings.
const writeStringifiedJsonCanonical = (raw: string, write: (chunk: string) => void): void => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    write('{"raw":');
    writeJsonString(raw, write);
    write('}');
    return;
  }
  write('{"parsed":');
  writeCanonicalJson(parsed, write);
  write('}');
};

type PureTextPart =
  | { readonly type: 'output_text' | 'input_text'; readonly field: 'text'; readonly value: string }
  | { readonly type: 'refusal'; readonly field: 'refusal'; readonly value: string };

const effectiveContentPartType = (
  part: Readonly<Record<string, unknown>>,
  isAssistant: boolean,
): unknown =>
  // Match `normalizeAssistantInputText`: assistant `input_text` emitted by some
  // upstreams is normalized to `output_text` before replay.
  isAssistant && part.type === 'input_text' ? 'output_text' : part.type;

const keepContentPartKey = (
  effectiveType: unknown,
  key: string,
  value: unknown,
): boolean => {
  if (key === 'id' || key === 'created_at' || key === 'created_by' || key === 'incomplete_details') {
    return false;
  }
  if (key === 'status' && value === 'completed') return false;
  if (effectiveType === 'output_text') {
    return key !== 'parsed' && key !== 'logprobs' && key !== 'annotations';
  }
  if (effectiveType === 'refusal') {
    return key !== 'parsed';
  }
  if (effectiveType === 'input_image') {
    // OpenAI treats omitted, null, and `'auto'` as equivalent defaults for `detail`.
    return !(key === 'detail' && (value === null || value === 'auto'));
  }
  return true;
};

const extractNormalizedPureTextPart = (
  part: unknown,
  isAssistant: boolean,
): PureTextPart | null => {
  if (!isJsonObject(part)) return null;
  const effectiveType = effectiveContentPartType(part, isAssistant);
  if (effectiveType !== 'output_text' && effectiveType !== 'input_text' && effectiveType !== 'refusal') {
    return null;
  }
  const field = effectiveType === 'refusal' ? 'refusal' : 'text';
  const textValue = part[field];
  if (typeof textValue !== 'string') return null;

  for (const key in part) {
    if (!Object.hasOwn(part, key) || key === 'type' || key === field) continue;
    const entry = part[key];
    if (!isJsonOmittedValue(entry) && keepContentPartKey(effectiveType, key, entry)) {
      return null;
    }
  }
  return effectiveType === 'refusal'
    ? { type: 'refusal', field: 'refusal', value: textValue }
    : { type: effectiveType, field: 'text', value: textValue };
};

const writePureTextPart = (part: PureTextPart, write: (chunk: string) => void): void => {
  if (part.field === 'text') {
    write('{"text":');
    writeJsonString(part.value, write);
    write(',"type":');
    writeJsonString(part.type, write);
    write('}');
  } else {
    write('{"refusal":');
    writeJsonString(part.value, write);
    write(',"type":"refusal"}');
  }
};

const writeNormalizedContentPart = (
  part: unknown,
  isAssistant: boolean,
  write: (chunk: string) => void,
): void => {
  if (!isJsonObject(part)) {
    writeCanonicalJson(part, write);
    return;
  }
  const effectiveType = effectiveContentPartType(part, isAssistant);
  writeCanonicalObject(
    part,
    write,
    (key, value) => keepContentPartKey(effectiveType, key, value),
    (key, value, out) => {
      writeCanonicalJson(key === 'type' ? effectiveType : value, out);
    },
  );
};

const mergePureTextParts = (left: PureTextPart, right: PureTextPart): PureTextPart =>
  left.field === 'refusal'
    ? { type: 'refusal', field: 'refusal', value: left.value + right.value }
    : { type: left.type, field: 'text', value: left.value + right.value };

// Stream coalesced content parts directly without cloning parts or allocating
// an intermediate array: adjacent plain text parts of the same type merge and
// empty plain text parts drop, while non-text parts and parts carrying extra
// keys such as `prompt_cache_breakpoint` stay verbatim.
const writeCoalescedContentParts = (
  parts: readonly unknown[],
  isAssistant: boolean,
  write: (chunk: string) => void,
): void => {
  write('[');
  let first = true;
  let pendingPure: PureTextPart | null = null;

  for (const rawPart of parts) {
    const pure = extractNormalizedPureTextPart(rawPart, isAssistant);
    if (pure === null) {
      if (pendingPure !== null) {
        if (!first) write(',');
        first = false;
        writePureTextPart(pendingPure, write);
        pendingPure = null;
      }
      if (!first) write(',');
      first = false;
      writeNormalizedContentPart(rawPart, isAssistant, write);
      continue;
    }
    if (pure.value === '') continue;
    if (pendingPure !== null && pendingPure.type === pure.type) {
      pendingPure = mergePureTextParts(pendingPure, pure);
    } else {
      if (pendingPure !== null) {
        if (!first) write(',');
        first = false;
        writePureTextPart(pendingPure, write);
      }
      pendingPure = pure;
    }
  }
  if (pendingPure !== null) {
    if (!first) write(',');
    writePureTextPart(pendingPure, write);
  }
  write(']');
};

const keepItemKey = (
  type: CanonicalOpenAIResponsesInputItem['type'],
  key: string,
  value: unknown,
): boolean => {
  if (key === 'created_at' || key === 'created_by' || key === 'incomplete_details') return false;
  if (key === 'id' && type !== 'item_reference') return false;
  if (key === 'status' && value === 'completed') return false;
  switch (type) {
  case 'message':
    return key !== 'phase';
  case 'web_search_call':
    // `web_search_call.results` is output-only (rejected on input replay).
    return key !== 'results';
  case 'file_search_call':
    return !(key === 'results' && value === null);
  case 'code_interpreter_call':
    return !(key === 'outputs' && value === null);
  case 'function_call':
    if (key === 'parsed_arguments') return false;
    // `nullOpenAIResponsesUnresolvedFunctionCallNamespace` sets explicit `null`
    // for default-namespace calls during replay; treat absent and `null` alike.
    return !((key === 'namespace' || key === 'caller') && value === null);
  case 'custom_tool_call':
    return !((key === 'namespace' || key === 'caller') && value === null);
  case 'function_call_output':
  case 'custom_tool_call_output':
    return !(key === 'caller' && value === null);
  default:
    return true;
  }
};

const writeShellCallOutputEntries = (
  entries: readonly unknown[],
  write: (chunk: string) => void,
): void => {
  write('[');
  for (let index = 0; index < entries.length; index++) {
    if (index > 0) write(',');
    const entry = entries[index];
    if (isJsonOmittedValue(entry)) {
      write('null');
    } else if (isJsonObject(entry)) {
      writeCanonicalObject(entry, write, key => key !== 'created_by');
    } else {
      writeCanonicalJson(entry, write);
    }
  }
  write(']');
};

// Fingerprint-only streaming item canonicalization (never sent upstream and
// never mutating or cloning input items): skips ephemeral envelope/output-only
// keys via `keepItemKey`, normalizes `function_call.arguments` as semantic
// JSON, and streams coalesced content parts directly into the hash sink.
const writeCanonicalItem = (
  item: CanonicalOpenAIResponsesInputItem,
  write: (chunk: string) => void,
): void => {
  const type = item.type;
  const record = item as unknown as Readonly<Record<string, unknown>>;
  writeCanonicalObject(
    record,
    write,
    (key, value) => keepItemKey(type, key, value),
    (key, value, out) => {
      if (type === 'message' && key === 'content') {
        const isAssistant = record.role === 'assistant';
        if (typeof value === 'string') {
          if (value === '') {
            out('[]');
          } else {
            out('[');
            writePureTextPart({ type: isAssistant ? 'output_text' : 'input_text', field: 'text', value }, out);
            out(']');
          }
          return;
        }
        if (Array.isArray(value)) {
          writeCoalescedContentParts(value, isAssistant, out);
          return;
        }
      } else if (type === 'function_call' && key === 'arguments' && typeof value === 'string') {
        writeStringifiedJsonCanonical(value, out);
        return;
      } else if ((type === 'function_call_output' || type === 'custom_tool_call_output') && key === 'output' && Array.isArray(value)) {
        writeCoalescedContentParts(value, false, out);
        return;
      } else if (type === 'shell_call_output' && key === 'output' && Array.isArray(value)) {
        writeShellCallOutputEntries(value, out);
        return;
      }
      writeCanonicalJson(value, out);
    },
  );
};

type NormalizedContentPart =
  | { readonly kind: 'pure'; readonly part: PureTextPart }
  | { readonly kind: 'canonical-json'; readonly json: string };

type CanonicalFieldEntry = readonly [key: string, canonicalJson: string];

const EMPTY_CONTENT_PARTS: readonly NormalizedContentPart[] = [];
const EMPTY_EXTRA_ENTRIES: readonly CanonicalFieldEntry[] = [];
const FIXED_ASSISTANT_KEYS = ['content', 'role', 'type'] as const;

// Scalar-only representation of a buffered assistant message so
// `UpstreamResponsesPrefixState` retains zero references to request payloads
// while supporting associative cross-boundary merging.
interface PendingAssistantMessage {
  readonly extraEntries: readonly CanonicalFieldEntry[];
  readonly extraKey: string;
  readonly content: readonly NormalizedContentPart[];
}

const coalesceNormalizedContentParts = (
  rawParts: readonly unknown[],
  isAssistant: boolean,
): readonly NormalizedContentPart[] => {
  const coalesced: NormalizedContentPart[] = [];
  for (const rawPart of rawParts) {
    const pure = extractNormalizedPureTextPart(rawPart, isAssistant);
    if (pure === null) {
      coalesced.push({
        kind: 'canonical-json',
        json: stringifyWith(write => writeNormalizedContentPart(rawPart, isAssistant, write)),
      });
      continue;
    }
    if (pure.value === '') continue;
    const prev = coalesced.at(-1);
    if (prev?.kind === 'pure' && prev.part.type === pure.type) {
      coalesced[coalesced.length - 1] = {
        kind: 'pure',
        part: mergePureTextParts(prev.part, pure),
      };
    } else {
      coalesced.push({ kind: 'pure', part: pure });
    }
  }
  return coalesced;
};

const mergeNormalizedContentParts = (
  left: readonly NormalizedContentPart[],
  right: readonly NormalizedContentPart[],
): readonly NormalizedContentPart[] => {
  if (left.length === 0) return right;
  if (right.length === 0) return left;
  const tail = left.at(-1)!;
  const head = right[0]!;
  if (tail.kind === 'pure' && head.kind === 'pure' && tail.part.type === head.part.type) {
    const mergedTail: NormalizedContentPart = {
      kind: 'pure',
      part: mergePureTextParts(tail.part, head.part),
    };
    return [...left.slice(0, -1), mergedTail, ...right.slice(1)];
  }
  return [...left, ...right];
};

const extractAssistantExtraEntries = (
  record: Readonly<Record<string, unknown>>,
): { readonly extraEntries: readonly CanonicalFieldEntry[]; readonly extraKey: string } => {
  let extraKeys: string[] | null = null;
  for (const key in record) {
    if (!Object.hasOwn(record, key) || key === 'type' || key === 'role' || key === 'content') continue;
    const entry = record[key];
    if (isJsonOmittedValue(entry) || !keepItemKey('message', key, entry)) continue;
    extraKeys ??= [];
    extraKeys.push(key);
  }
  if (extraKeys === null) {
    return { extraEntries: EMPTY_EXTRA_ENTRIES, extraKey: '' };
  }
  if (extraKeys.length > 1) extraKeys.sort();
  const extraEntries: CanonicalFieldEntry[] = extraKeys.map(key => [key, stringifyCanonicalJson(record[key])]);
  const extraKey = stringifyWith(write => {
    for (let index = 0; index < extraEntries.length; index++) {
      if (index > 0) write(',');
      writeJsonString(extraEntries[index]![0], write);
      write(':');
      write(extraEntries[index]![1]);
    }
  });
  return { extraEntries, extraKey };
};

const toPendingAssistantMessage = (
  item: CanonicalOpenAIResponsesInputItem,
): PendingAssistantMessage | null => {
  if (item.type !== 'message') return null;
  const record = item as unknown as Readonly<Record<string, unknown>>;
  if (record.role !== 'assistant') return null;
  let content: readonly NormalizedContentPart[];
  if (typeof record.content === 'string') {
    content = record.content === ''
      ? EMPTY_CONTENT_PARTS
      : [{ kind: 'pure', part: { type: 'output_text', field: 'text', value: record.content } }];
  } else if (Array.isArray(record.content)) {
    content = coalesceNormalizedContentParts(record.content, true);
  } else {
    return null;
  }
  const { extraEntries, extraKey } = extractAssistantExtraEntries(record);
  return { extraEntries, extraKey, content };
};

const writeNormalizedContentParts = (
  parts: readonly NormalizedContentPart[],
  write: (chunk: string) => void,
): void => {
  write('[');
  for (let index = 0; index < parts.length; index++) {
    if (index > 0) write(',');
    const entry = parts[index]!;
    if (entry.kind === 'pure') {
      writePureTextPart(entry.part, write);
    } else {
      write(entry.json);
    }
  }
  write(']');
};

const writePendingAssistantMessage = (
  pending: PendingAssistantMessage,
  write: (chunk: string) => void,
): void => {
  if (pending.extraEntries.length === 0) {
    write('{"content":');
    writeNormalizedContentParts(pending.content, write);
    write(',"role":"assistant","type":"message"}');
    return;
  }
  write('{');
  let extraIndex = 0;
  let fixedIndex = 0;
  let first = true;
  while (extraIndex < pending.extraEntries.length || fixedIndex < FIXED_ASSISTANT_KEYS.length) {
    if (!first) write(',');
    first = false;
    const extra = pending.extraEntries[extraIndex];
    const fixedKey = FIXED_ASSISTANT_KEYS[fixedIndex];
    if (extra !== undefined && (fixedKey === undefined || extra[0] < fixedKey)) {
      writeJsonString(extra[0], write);
      write(':');
      write(extra[1]);
      extraIndex += 1;
    } else {
      writeJsonString(fixedKey!, write);
      write(':');
      if (fixedKey === 'content') {
        writeNormalizedContentParts(pending.content, write);
      } else if (fixedKey === 'role') {
        write('"assistant"');
      } else {
        write('"message"');
      }
      fixedIndex += 1;
    }
  }
  write('}');
};

// Incremental Merkle chain state that buffers a trailing canonical assistant
// message so adjacent assistant messages (including across skipped `reasoning`
// items or across a turn boundary) fold associatively into a single leaf.
export interface UpstreamResponsesPrefixState {
  readonly sealedHash: string;
  readonly pendingAssistantMessage: PendingAssistantMessage | null;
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
        sealedHash: hashMerkleStep(
          state.sealedHash,
          write => writePendingAssistantMessage(state.pendingAssistantMessage!, write),
        ),
        pendingAssistantMessage: null,
      }
);

const advanceUpstreamResponsesPrefixState = (
  state: UpstreamResponsesPrefixState,
  item: CanonicalOpenAIResponsesInputItem,
): UpstreamResponsesPrefixState => {
  if (item.type === 'reasoning') return state;

  const assistant = toPendingAssistantMessage(item);
  if (assistant !== null) {
    if (
      state.pendingAssistantMessage !== null
      && state.pendingAssistantMessage.extraKey === assistant.extraKey
    ) {
      return {
        sealedHash: state.sealedHash,
        pendingAssistantMessage: {
          extraEntries: state.pendingAssistantMessage.extraEntries,
          extraKey: state.pendingAssistantMessage.extraKey,
          content: mergeNormalizedContentParts(state.pendingAssistantMessage.content, assistant.content),
        },
      };
    }
    const flushed = flushUpstreamResponsesPrefixState(state);
    return {
      sealedHash: flushed.sealedHash,
      pendingAssistantMessage: assistant,
    };
  }

  const flushed = flushUpstreamResponsesPrefixState(state);
  return {
    sealedHash: hashMerkleStep(flushed.sealedHash, write => writeCanonicalItem(item, write)),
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
