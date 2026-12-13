import type { ProtocolOperationError } from '../ops.ts';
import {
  createPolyHasher,
  derivePolyHashKey,
  finalizePolyHashHex,
  type PolyHashDigest,
  type PolyHasher,
  type PolyHashKey,
} from '@floway-dev/poly-hash';
import {
  concatTextValues,
  isJsonObject,
  isLazyText,
  isOpenAIErrorBody,
  isRawNumber,
  isTextValue,
  isTextValueNonEmpty,
  writeJsonStringContent,
  type TextValue,
} from '@floway-dev/protocols/common';
import {
  isOpenAIResponsesCompactionItem,
  isOpenAIResponsesOutputBoundaryItem,
  toOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesOutputItemEx,
} from '@floway-dev/protocols/openai-responses';

const UPSTREAM_RESPONSES_MAX_LOOKUP_CANDIDATES = 4;

export const UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN = 'floway:egress-prefix:v2';
const PREFIX_HASH_OUTPUT_PREFIX = 'v2:';

export const deriveUpstreamResponsesPrefixHashKey = (
  secret: string | Uint8Array,
): PolyHashKey => derivePolyHashKey(secret, UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN);

const writeJsonString = (value: TextValue, hasher: PolyHasher): void => {
  hasher.updateUtf8String('"');
  if (typeof value === 'string') {
    writeJsonStringContent(value, chunk => {
      hasher.updateUtf8String(chunk);
    });
  } else {
    for (const chunk of value.chunks) {
      if (chunk.kind === 'inline') {
        writeJsonStringContent(chunk.text, part => {
          hasher.updateUtf8String(part);
        });
      } else {
        hasher.updateDigest(chunk.blob.jsonEscapedPolyHash);
      }
    }
  }
  hasher.updateUtf8String('"');
};

const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

const writeCanonicalObject = (
  obj: Readonly<Record<string, unknown>>,
  hasher: PolyHasher,
  keepKey?: (key: string, value: unknown) => boolean,
  writeValue?: (key: string, value: unknown, hasher: PolyHasher) => void,
): void => {
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  hasher.updateUtf8String('{');
  let first = true;
  for (const key of keys) {
    const entry = obj[key];
    if (isJsonOmittedValue(entry)) continue;
    if (keepKey !== undefined && !keepKey(key, entry)) continue;
    if (!first) hasher.updateUtf8String(',');
    first = false;
    writeJsonString(key, hasher);
    hasher.updateUtf8String(':');
    if (writeValue !== undefined) {
      writeValue(key, entry, hasher);
    } else {
      writeCanonicalJson(entry, hasher);
    }
  }
  hasher.updateUtf8String('}');
};

// Streams deterministic key-sorted JSON directly from immutable JS values
// (including O(1) `LazyText` blob digests) without allocating cloned objects,
// mutating keys, or creating generator frames.
const writeCanonicalJson = (value: unknown, hasher: PolyHasher): void => {
  if (typeof value === 'string' || isLazyText(value)) {
    writeJsonString(value, hasher);
    return;
  }
  if (typeof value === 'number') {
    hasher.updateUtf8String(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (isRawNumber(value)) {
    hasher.updateUtf8String((value as { readonly rawJSON: string }).rawJSON);
    return;
  }
  if (typeof value === 'boolean') {
    hasher.updateUtf8String(value ? 'true' : 'false');
    return;
  }
  if (value === null || typeof value !== 'object') {
    hasher.updateUtf8String('null');
    return;
  }
  if (Array.isArray(value)) {
    hasher.updateUtf8String('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) hasher.updateUtf8String(',');
      const entry = value[index];
      if (isJsonOmittedValue(entry)) {
        hasher.updateUtf8String('null');
      } else {
        writeCanonicalJson(entry, hasher);
      }
    }
    hasher.updateUtf8String(']');
    return;
  }
  writeCanonicalObject(value as Readonly<Record<string, unknown>>, hasher);
};

const digestWith = (
  key: PolyHashKey,
  emit: (hasher: PolyHasher) => void,
): PolyHashDigest => {
  const hasher = createPolyHasher(key);
  emit(hasher);
  return hasher.digest();
};

// Canonical JSON serialization escapes every ASCII control character (including
// `\n`), so newline-delimiting records inside one associative Poly130 byte
// stream is prefix-free while allowing precomputed leaf digests to combine in O(1).
const RECORD_DELIMITER = '\n';

export const formatUpstreamResponsesPrefixHash = (
  key: PolyHashKey,
  digest: PolyHashDigest,
): string => `${PREFIX_HASH_OUTPUT_PREFIX}${finalizePolyHashHex(key, digest)}`;

// Wrap parsed vs unparseable upstream-emitted JSON strings in disjoint objects
// so semantically identical JSON re-serialized with different whitespace or key
// order converges without colliding with raw invalid JSON strings.
const writeStringifiedJsonCanonical = (raw: string, hasher: PolyHasher): void => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    hasher.updateUtf8String('{"raw":');
    writeJsonString(raw, hasher);
    hasher.updateUtf8String('}');
    return;
  }
  hasher.updateUtf8String('{"parsed":');
  writeCanonicalJson(parsed, hasher);
  hasher.updateUtf8String('}');
};

type PureTextPart =
  | { readonly type: 'output_text' | 'input_text'; readonly field: 'text'; readonly value: TextValue }
  | { readonly type: 'refusal'; readonly field: 'refusal'; readonly value: TextValue };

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
  if (!isTextValue(textValue)) return null;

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

const writePureTextPart = (part: PureTextPart, hasher: PolyHasher): void => {
  if (part.field === 'text') {
    hasher.updateUtf8String('{"text":');
    writeJsonString(part.value, hasher);
    hasher.updateUtf8String(',"type":');
    writeJsonString(part.type, hasher);
    hasher.updateUtf8String('}');
  } else {
    hasher.updateUtf8String('{"refusal":');
    writeJsonString(part.value, hasher);
    hasher.updateUtf8String(',"type":"refusal"}');
  }
};

const writeNormalizedContentPart = (
  part: unknown,
  isAssistant: boolean,
  hasher: PolyHasher,
): void => {
  if (!isJsonObject(part)) {
    writeCanonicalJson(part, hasher);
    return;
  }
  const effectiveType = effectiveContentPartType(part, isAssistant);
  writeCanonicalObject(
    part,
    hasher,
    (key, value) => keepContentPartKey(effectiveType, key, value),
    (key, value, out) => {
      writeCanonicalJson(key === 'type' ? effectiveType : value, out);
    },
  );
};

const mergePureTextParts = (left: PureTextPart, right: PureTextPart): PureTextPart =>
  left.field === 'refusal'
    ? { type: 'refusal', field: 'refusal', value: concatTextValues(left.value, right.value) }
    : { type: left.type, field: 'text', value: concatTextValues(left.value, right.value) };

// Stream coalesced content parts directly without cloning parts or allocating
// an intermediate array: adjacent plain text parts of the same type merge and
// empty plain text parts drop, while non-text parts and parts carrying extra
// keys such as `prompt_cache_breakpoint` stay verbatim.
const writeCoalescedContentParts = (
  parts: readonly unknown[],
  isAssistant: boolean,
  hasher: PolyHasher,
): void => {
  hasher.updateUtf8String('[');
  let first = true;
  let pendingPure: PureTextPart | null = null;

  for (const rawPart of parts) {
    const pure = extractNormalizedPureTextPart(rawPart, isAssistant);
    if (pure === null) {
      if (pendingPure !== null) {
        if (!first) hasher.updateUtf8String(',');
        first = false;
        writePureTextPart(pendingPure, hasher);
        pendingPure = null;
      }
      if (!first) hasher.updateUtf8String(',');
      first = false;
      writeNormalizedContentPart(rawPart, isAssistant, hasher);
      continue;
    }
    if (!isTextValueNonEmpty(pure.value)) continue;
    if (pendingPure !== null && pendingPure.type === pure.type) {
      pendingPure = mergePureTextParts(pendingPure, pure);
    } else {
      if (pendingPure !== null) {
        if (!first) hasher.updateUtf8String(',');
        first = false;
        writePureTextPart(pendingPure, hasher);
      }
      pendingPure = pure;
    }
  }
  if (pendingPure !== null) {
    if (!first) hasher.updateUtf8String(',');
    writePureTextPart(pendingPure, hasher);
  }
  hasher.updateUtf8String(']');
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
  hasher: PolyHasher,
): void => {
  hasher.updateUtf8String('[');
  for (let index = 0; index < entries.length; index++) {
    if (index > 0) hasher.updateUtf8String(',');
    const entry = entries[index];
    if (isJsonOmittedValue(entry)) {
      hasher.updateUtf8String('null');
    } else if (isJsonObject(entry)) {
      writeCanonicalObject(entry, hasher, key => key !== 'created_by');
    } else {
      writeCanonicalJson(entry, hasher);
    }
  }
  hasher.updateUtf8String(']');
};

// Fingerprint-only streaming item canonicalization (never sent upstream and
// never mutating or cloning input items): skips ephemeral envelope/output-only
// keys via `keepItemKey`, normalizes `function_call.arguments` as semantic
// JSON, and streams coalesced content parts directly into the hash sink.
const writeCanonicalItem = (
  item: CanonicalOpenAIResponsesInputItem,
  hasher: PolyHasher,
): void => {
  const type = item.type;
  const record = item as unknown as Readonly<Record<string, unknown>>;
  writeCanonicalObject(
    record,
    hasher,
    (key, value) => keepItemKey(type, key, value),
    (key, value, out) => {
      if (type === 'message' && key === 'content') {
        const isAssistant = record.role === 'assistant';
        if (isTextValue(value)) {
          if (!isTextValueNonEmpty(value)) {
            out.updateUtf8String('[]');
          } else {
            out.updateUtf8String('[');
            writePureTextPart({ type: isAssistant ? 'output_text' : 'input_text', field: 'text', value }, out);
            out.updateUtf8String(']');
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
  | { readonly kind: 'canonical-digest'; readonly digest: PolyHashDigest };

type CanonicalFieldEntry = readonly [key: string, canonicalDigest: PolyHashDigest];

const EMPTY_CONTENT_PARTS: readonly NormalizedContentPart[] = [];
const EMPTY_EXTRA_ENTRIES: readonly CanonicalFieldEntry[] = [];
const FIXED_ASSISTANT_KEYS = ['content', 'role', 'type'] as const;

// Scalar-only representation of a buffered assistant message so
// `UpstreamResponsesPrefixState` retains zero references to request payloads
// while supporting associative cross-boundary merging (including `LazyText`).
interface PendingAssistantMessage {
  readonly extraEntries: readonly CanonicalFieldEntry[];
  readonly extraKey: string;
  readonly content: readonly NormalizedContentPart[];
}

const coalesceNormalizedContentParts = (
  key: PolyHashKey,
  rawParts: readonly unknown[],
  isAssistant: boolean,
): readonly NormalizedContentPart[] => {
  const coalesced: NormalizedContentPart[] = [];
  for (const rawPart of rawParts) {
    const pure = extractNormalizedPureTextPart(rawPart, isAssistant);
    if (pure === null) {
      coalesced.push({
        kind: 'canonical-digest',
        digest: digestWith(key, hasher => writeNormalizedContentPart(rawPart, isAssistant, hasher)),
      });
      continue;
    }
    if (!isTextValueNonEmpty(pure.value)) continue;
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
  polyKey: PolyHashKey,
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
  const extraEntries: CanonicalFieldEntry[] = extraKeys.map(key => [
    key,
    digestWith(polyKey, hasher => writeCanonicalJson(record[key], hasher)),
  ]);
  const extraKey = finalizePolyHashHex(
    polyKey,
    digestWith(polyKey, hasher => {
      for (let index = 0; index < extraEntries.length; index++) {
        if (index > 0) hasher.updateUtf8String(',');
        writeJsonString(extraEntries[index]![0], hasher);
        hasher.updateUtf8String(':');
        hasher.updateDigest(extraEntries[index]![1]);
      }
    }),
  );
  return { extraEntries, extraKey };
};

const toPendingAssistantMessage = (
  key: PolyHashKey,
  item: CanonicalOpenAIResponsesInputItem,
): PendingAssistantMessage | null => {
  if (item.type !== 'message') return null;
  const record = item as unknown as Readonly<Record<string, unknown>>;
  if (record.role !== 'assistant') return null;
  let content: readonly NormalizedContentPart[];
  if (isTextValue(record.content)) {
    content = !isTextValueNonEmpty(record.content)
      ? EMPTY_CONTENT_PARTS
      : [{ kind: 'pure', part: { type: 'output_text', field: 'text', value: record.content } }];
  } else if (Array.isArray(record.content)) {
    content = coalesceNormalizedContentParts(key, record.content, true);
  } else {
    return null;
  }
  const { extraEntries, extraKey } = extractAssistantExtraEntries(key, record);
  return { extraEntries, extraKey, content };
};

const writeNormalizedContentParts = (
  parts: readonly NormalizedContentPart[],
  hasher: PolyHasher,
): void => {
  hasher.updateUtf8String('[');
  for (let index = 0; index < parts.length; index++) {
    if (index > 0) hasher.updateUtf8String(',');
    const entry = parts[index]!;
    if (entry.kind === 'pure') {
      writePureTextPart(entry.part, hasher);
    } else {
      hasher.updateDigest(entry.digest);
    }
  }
  hasher.updateUtf8String(']');
};

const writePendingAssistantMessage = (
  pending: PendingAssistantMessage,
  hasher: PolyHasher,
): void => {
  if (pending.extraEntries.length === 0) {
    hasher.updateUtf8String('{"content":');
    writeNormalizedContentParts(pending.content, hasher);
    hasher.updateUtf8String(',"role":"assistant","type":"message"}');
    return;
  }
  hasher.updateUtf8String('{');
  let extraIndex = 0;
  let fixedIndex = 0;
  let first = true;
  while (extraIndex < pending.extraEntries.length || fixedIndex < FIXED_ASSISTANT_KEYS.length) {
    if (!first) hasher.updateUtf8String(',');
    first = false;
    const extra = pending.extraEntries[extraIndex];
    const fixedKey = FIXED_ASSISTANT_KEYS[fixedIndex];
    if (extra !== undefined && (fixedKey === undefined || extra[0] < fixedKey)) {
      writeJsonString(extra[0], hasher);
      hasher.updateUtf8String(':');
      hasher.updateDigest(extra[1]);
      extraIndex += 1;
    } else {
      writeJsonString(fixedKey!, hasher);
      hasher.updateUtf8String(':');
      if (fixedKey === 'content') {
        writeNormalizedContentParts(pending.content, hasher);
      } else if (fixedKey === 'role') {
        hasher.updateUtf8String('"assistant"');
      } else {
        hasher.updateUtf8String('"message"');
      }
      fixedIndex += 1;
    }
  }
  hasher.updateUtf8String('}');
};

// Incremental Poly130 prefix state that buffers a trailing canonical assistant
// message so adjacent assistant messages (including across skipped `reasoning`
// items or across a turn boundary) fold associatively into a single record.
export interface UpstreamResponsesPrefixState {
  readonly sealedDigest: PolyHashDigest;
  readonly pendingAssistantMessage: PendingAssistantMessage | null;
}

export const createUpstreamResponsesPrefixState = (
  seedDigest: PolyHashDigest,
): UpstreamResponsesPrefixState => ({
  sealedDigest: seedDigest,
  pendingAssistantMessage: null,
});

const flushPendingAssistantToHasher = (
  hasher: PolyHasher,
  pending: PendingAssistantMessage | null,
): null => {
  if (pending !== null) {
    writePendingAssistantMessage(pending, hasher);
    hasher.updateUtf8String(RECORD_DELIMITER);
  }
  return null;
};

const feedItemToPrefixHasher = (
  key: PolyHashKey,
  hasher: PolyHasher,
  pending: PendingAssistantMessage | null,
  item: CanonicalOpenAIResponsesInputItem,
): PendingAssistantMessage | null => {
  if (item.type === 'reasoning') return pending;

  const assistant = toPendingAssistantMessage(key, item);
  if (assistant !== null) {
    if (pending !== null && pending.extraKey === assistant.extraKey) {
      return {
        extraEntries: pending.extraEntries,
        extraKey: pending.extraKey,
        content: mergeNormalizedContentParts(pending.content, assistant.content),
      };
    }
    flushPendingAssistantToHasher(hasher, pending);
    return assistant;
  }

  flushPendingAssistantToHasher(hasher, pending);
  writeCanonicalItem(item, hasher);
  hasher.updateUtf8String(RECORD_DELIMITER);
  return null;
};

export const advanceUpstreamResponsesPrefixStateMany = (
  key: PolyHashKey,
  initialState: UpstreamResponsesPrefixState,
  items: readonly CanonicalOpenAIResponsesInputItem[],
): UpstreamResponsesPrefixState => {
  if (items.length === 0) return initialState;
  const hasher = createPolyHasher(key, initialState.sealedDigest);
  let pending = initialState.pendingAssistantMessage;
  for (const item of items) {
    pending = feedItemToPrefixHasher(key, hasher, pending, item);
  }
  return {
    sealedDigest: hasher.digest(),
    pendingAssistantMessage: pending,
  };
};

export const finalizeUpstreamResponsesPrefixHash = (
  key: PolyHashKey,
  state: UpstreamResponsesPrefixState,
): string => {
  if (state.pendingAssistantMessage === null) {
    return formatUpstreamResponsesPrefixHash(key, state.sealedDigest);
  }
  const hasher = createPolyHasher(key, state.sealedDigest);
  flushPendingAssistantToHasher(hasher, state.pendingAssistantMessage);
  return formatUpstreamResponsesPrefixHash(key, hasher.digest());
};

// Seed the per-conversation Poly130 prefix stream with the upstream-declared
// scope key and upstream model id so responses never cross upstream
// endpoint/account or model boundaries under the same caller scope.
export const computeUpstreamResponsesPrefixSeed = (
  key: PolyHashKey,
  scopeKey: string,
  upstreamModelId: string,
): PolyHashDigest => {
  const hasher = createPolyHasher(key);
  writeCanonicalJson([UPSTREAM_RESPONSES_PREFIX_HASH_DOMAIN, scopeKey, upstreamModelId], hasher);
  hasher.updateUtf8String(RECORD_DELIMITER);
  return hasher.digest();
};

export const advanceUpstreamResponsesPrefixHashMany = (
  key: PolyHashKey,
  seedDigest: PolyHashDigest,
  items: readonly CanonicalOpenAIResponsesInputItem[],
): string =>
  finalizeUpstreamResponsesPrefixHash(
    key,
    advanceUpstreamResponsesPrefixStateMany(key, createUpstreamResponsesPrefixState(seedDigest), items),
  );

export interface UpstreamResponsesPrefixCandidate {
  readonly splitIndex: number;
  readonly prefixHash: string;
}

export interface UpstreamResponsesPrefixScan {
  readonly candidatesDesc: readonly UpstreamResponsesPrefixCandidate[];
  readonly hashedThroughIndex: number;
  // Checkpoint state at `hashedThroughIndex` (`createUpstreamResponsesPrefixState(seedDigest)`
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
  key: PolyHashKey,
  seedDigest: PolyHashDigest,
  input: readonly CanonicalOpenAIResponsesInputItem[],
): UpstreamResponsesPrefixScan => {
  const initialState = createUpstreamResponsesPrefixState(seedDigest);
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
  const hasher = createPolyHasher(key, seedDigest);
  let pending: PendingAssistantMessage | null = null;
  for (let index = 0; index < maxSplit; index++) {
    pending = feedItemToPrefixHasher(key, hasher, pending, input[index]!);
    const nextLength = index + 1;
    if (boundarySet.has(nextLength)) {
      // `input[nextLength]` is guaranteed non-boundary (neither assistant
      // message nor reasoning), so flushing here is exact and avoids re-hashing
      // the trailing assistant message on the next item.
      pending = flushPendingAssistantToHasher(hasher, pending);
      candidatesAsc.push({
        splitIndex: nextLength,
        prefixHash: formatUpstreamResponsesPrefixHash(key, hasher.digest()),
      });
    }
  }

  return {
    candidatesDesc: candidatesAsc.toReversed(),
    hashedThroughIndex: maxSplit,
    stateAtHashedThrough: {
      sealedDigest: hasher.digest(),
      pendingAssistantMessage: pending,
    },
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
