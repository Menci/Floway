import type { CanonicalOpenAIResponsesInputItem } from './index.ts';
import {
  isJsonOmittedValue,
  writeCanonicalJson,
  writeCanonicalJsonObject,
  writeCanonicalJsonString,
  type CanonicalJsonSink,
  type IncrementalJsonHashCheckpoint,
  type IncrementalJsonHasher,
  type IncrementalJsonHashStream,
} from '../common/canonical-json.ts';
import { isJsonObject } from '../common/json.ts';
import {
  concatTextValues,
  isTextValue,
  isTextValueNonEmpty,
  type TextValue,
} from '../common/lazy-text.ts';

// Canonical JSON escapes every ASCII control character (including `\n`), so
// newline-delimiting records inside one associative byte stream is prefix-free
// while allowing precomputed leaf digests to combine in O(1).
export const OPENAI_RESPONSES_HISTORY_RECORD_DELIMITER = '\n';

const checkpointWith = (
  hasher: IncrementalJsonHasher,
  emit: (stream: IncrementalJsonHashStream) => void,
): IncrementalJsonHashCheckpoint => {
  const stream = hasher.create();
  emit(stream);
  return stream.checkpoint();
};

// Wrap parsed vs unparseable upstream-emitted JSON strings in disjoint objects
// so semantically identical JSON re-serialized with different whitespace or key
// order converges without colliding with raw invalid JSON strings.
const writeStringifiedJsonCanonical = (raw: string, sink: CanonicalJsonSink): void => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    sink.writeText('{"raw":');
    writeCanonicalJsonString(raw, sink);
    sink.writeText('}');
    return;
  }
  sink.writeText('{"parsed":');
  writeCanonicalJson(parsed, sink);
  sink.writeText('}');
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

const writePureTextPart = (part: PureTextPart, sink: CanonicalJsonSink): void => {
  if (part.field === 'text') {
    sink.writeText('{"text":');
    writeCanonicalJsonString(part.value, sink);
    sink.writeText(',"type":');
    writeCanonicalJsonString(part.type, sink);
    sink.writeText('}');
  } else {
    sink.writeText('{"refusal":');
    writeCanonicalJsonString(part.value, sink);
    sink.writeText(',"type":"refusal"}');
  }
};

const writeNormalizedContentPart = (
  part: unknown,
  isAssistant: boolean,
  sink: CanonicalJsonSink,
): void => {
  if (!isJsonObject(part)) {
    writeCanonicalJson(part, sink);
    return;
  }
  const effectiveType = effectiveContentPartType(part, isAssistant);
  writeCanonicalJsonObject(
    part,
    sink,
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
  sink: CanonicalJsonSink,
): void => {
  sink.writeText('[');
  let first = true;
  let pendingPure: PureTextPart | null = null;

  for (const rawPart of parts) {
    const pure = extractNormalizedPureTextPart(rawPart, isAssistant);
    if (pure === null) {
      if (pendingPure !== null) {
        if (!first) sink.writeText(',');
        first = false;
        writePureTextPart(pendingPure, sink);
        pendingPure = null;
      }
      if (!first) sink.writeText(',');
      first = false;
      writeNormalizedContentPart(rawPart, isAssistant, sink);
      continue;
    }
    if (!isTextValueNonEmpty(pure.value)) continue;
    if (pendingPure !== null && pendingPure.type === pure.type) {
      pendingPure = mergePureTextParts(pendingPure, pure);
    } else {
      if (pendingPure !== null) {
        if (!first) sink.writeText(',');
        first = false;
        writePureTextPart(pendingPure, sink);
      }
      pendingPure = pure;
    }
  }
  if (pendingPure !== null) {
    if (!first) sink.writeText(',');
    writePureTextPart(pendingPure, sink);
  }
  sink.writeText(']');
};

const keepItemKey = (
  type: CanonicalOpenAIResponsesInputItem<TextValue>['type'],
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
    // Default-namespace function calls may be echoed with explicit `null`;
    // treat absent and `null` alike.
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
  sink: CanonicalJsonSink,
): void => {
  sink.writeText('[');
  for (let index = 0; index < entries.length; index++) {
    if (index > 0) sink.writeText(',');
    const entry = entries[index];
    if (isJsonOmittedValue(entry)) {
      sink.writeText('null');
    } else if (isJsonObject(entry)) {
      writeCanonicalJsonObject(entry, sink, key => key !== 'created_by');
    } else {
      writeCanonicalJson(entry, sink);
    }
  }
  sink.writeText(']');
};

// Fingerprint-only streaming item canonicalization (never sent upstream and
// never mutating or cloning input items): skips ephemeral envelope/output-only
// keys via `keepItemKey`, normalizes `function_call.arguments` as semantic
// JSON, and streams coalesced content parts directly into the sink.
const writeCanonicalItem = (
  item: CanonicalOpenAIResponsesInputItem<TextValue>,
  sink: CanonicalJsonSink,
): void => {
  const type = item.type;
  const record = item as unknown as Readonly<Record<string, unknown>>;
  writeCanonicalJsonObject(
    record,
    sink,
    (key, value) => keepItemKey(type, key, value),
    (key, value, out) => {
      if (type === 'message' && key === 'content') {
        const isAssistant = record.role === 'assistant';
        if (isTextValue(value)) {
          if (!isTextValueNonEmpty(value)) {
            out.writeText('[]');
          } else {
            out.writeText('[');
            writePureTextPart({ type: isAssistant ? 'output_text' : 'input_text', field: 'text', value }, out);
            out.writeText(']');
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
  | { readonly kind: 'canonical-checkpoint'; readonly checkpoint: IncrementalJsonHashCheckpoint };

type CanonicalFieldEntry = readonly [key: string, canonicalCheckpoint: IncrementalJsonHashCheckpoint];

const EMPTY_CONTENT_PARTS: readonly NormalizedContentPart[] = [];
const EMPTY_EXTRA_ENTRIES: readonly CanonicalFieldEntry[] = [];
const FIXED_ASSISTANT_KEYS = ['content', 'role', 'type'] as const;

// Buffered assistant message holding precomputed checkpoints and immutable
// `TextValue`s detached from request payload containers so incremental history
// supports associative cross-boundary merging without retaining outer request
// objects.
interface PendingAssistantMessage {
  readonly extraEntries: readonly CanonicalFieldEntry[];
  readonly extraKey: string;
  readonly content: readonly NormalizedContentPart[];
}

const coalesceNormalizedContentParts = (
  hasher: IncrementalJsonHasher,
  rawParts: readonly unknown[],
  isAssistant: boolean,
): readonly NormalizedContentPart[] => {
  const coalesced: NormalizedContentPart[] = [];
  for (const rawPart of rawParts) {
    const pure = extractNormalizedPureTextPart(rawPart, isAssistant);
    if (pure === null) {
      coalesced.push({
        kind: 'canonical-checkpoint',
        checkpoint: checkpointWith(hasher, stream => writeNormalizedContentPart(rawPart, isAssistant, stream)),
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
  hasher: IncrementalJsonHasher,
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
    checkpointWith(hasher, stream => writeCanonicalJson(record[key], stream)),
  ]);
  const extraKey = hasher.finalize(
    checkpointWith(hasher, stream => {
      for (let index = 0; index < extraEntries.length; index++) {
        if (index > 0) stream.writeText(',');
        writeCanonicalJsonString(extraEntries[index]![0], stream);
        stream.writeText(':');
        stream.writeCheckpoint(extraEntries[index]![1]);
      }
    }),
  );
  return { extraEntries, extraKey };
};

const toPendingAssistantMessage = (
  hasher: IncrementalJsonHasher,
  item: CanonicalOpenAIResponsesInputItem<TextValue>,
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
    content = coalesceNormalizedContentParts(hasher, record.content, true);
  } else {
    return null;
  }
  const { extraEntries, extraKey } = extractAssistantExtraEntries(hasher, record);
  return { extraEntries, extraKey, content };
};

const writeNormalizedContentParts = (
  parts: readonly NormalizedContentPart[],
  stream: IncrementalJsonHashStream,
): void => {
  stream.writeText('[');
  for (let index = 0; index < parts.length; index++) {
    if (index > 0) stream.writeText(',');
    const entry = parts[index]!;
    if (entry.kind === 'pure') {
      writePureTextPart(entry.part, stream);
    } else {
      stream.writeCheckpoint(entry.checkpoint);
    }
  }
  stream.writeText(']');
};

const writePendingAssistantMessage = (
  pending: PendingAssistantMessage,
  stream: IncrementalJsonHashStream,
): void => {
  if (pending.extraEntries.length === 0) {
    stream.writeText('{"content":');
    writeNormalizedContentParts(pending.content, stream);
    stream.writeText(',"role":"assistant","type":"message"}');
    return;
  }
  stream.writeText('{');
  let extraIndex = 0;
  let fixedIndex = 0;
  let first = true;
  while (extraIndex < pending.extraEntries.length || fixedIndex < FIXED_ASSISTANT_KEYS.length) {
    if (!first) stream.writeText(',');
    first = false;
    const extra = pending.extraEntries[extraIndex];
    const fixedKey = FIXED_ASSISTANT_KEYS[fixedIndex];
    if (extra !== undefined && (fixedKey === undefined || extra[0] < fixedKey)) {
      writeCanonicalJsonString(extra[0], stream);
      stream.writeText(':');
      stream.writeCheckpoint(extra[1]);
      extraIndex += 1;
    } else {
      writeCanonicalJsonString(fixedKey!, stream);
      stream.writeText(':');
      if (fixedKey === 'content') {
        writeNormalizedContentParts(pending.content, stream);
      } else if (fixedKey === 'role') {
        stream.writeText('"assistant"');
      } else {
        stream.writeText('"message"');
      }
      fixedIndex += 1;
    }
  }
  stream.writeText('}');
};

const flushPendingAssistantToStream = (
  stream: IncrementalJsonHashStream,
  pending: PendingAssistantMessage | null,
): null => {
  if (pending !== null) {
    writePendingAssistantMessage(pending, stream);
    stream.writeText(OPENAI_RESPONSES_HISTORY_RECORD_DELIMITER);
  }
  return null;
};

const feedItemToHistoryStream = (
  hasher: IncrementalJsonHasher,
  stream: IncrementalJsonHashStream,
  pending: PendingAssistantMessage | null,
  item: CanonicalOpenAIResponsesInputItem<TextValue>,
): PendingAssistantMessage | null => {
  if (item.type === 'reasoning') return pending;

  const assistant = toPendingAssistantMessage(hasher, item);
  if (assistant !== null) {
    if (pending !== null && pending.extraKey === assistant.extraKey) {
      return {
        extraEntries: pending.extraEntries,
        extraKey: pending.extraKey,
        content: mergeNormalizedContentParts(pending.content, assistant.content),
      };
    }
    flushPendingAssistantToStream(stream, pending);
    return assistant;
  }

  flushPendingAssistantToStream(stream, pending);
  writeCanonicalItem(item, stream);
  stream.writeText(OPENAI_RESPONSES_HISTORY_RECORD_DELIMITER);
  return null;
};

// Incremental canonical history state that buffers a trailing assistant message
// so adjacent assistant messages (including across skipped `reasoning` items or
// across a turn boundary) fold associatively into a single record.
export interface OpenAIResponsesCanonicalHistoryState {
  readonly sealedCheckpoint: IncrementalJsonHashCheckpoint;
  readonly pendingAssistantMessage: PendingAssistantMessage | null;
}

export const createOpenAIResponsesCanonicalHistoryState = (
  seedCheckpoint: IncrementalJsonHashCheckpoint,
): OpenAIResponsesCanonicalHistoryState => ({
  sealedCheckpoint: seedCheckpoint,
  pendingAssistantMessage: null,
});

export interface OpenAIResponsesCanonicalHistoryCursor {
  feed(item: CanonicalOpenAIResponsesInputItem<TextValue>): void;
  flushAndFinalize(): string;
  state(): OpenAIResponsesCanonicalHistoryState;
}

export const createOpenAIResponsesCanonicalHistoryCursor = (
  hasher: IncrementalJsonHasher,
  initialState: OpenAIResponsesCanonicalHistoryState,
): OpenAIResponsesCanonicalHistoryCursor => {
  const stream = hasher.create(initialState.sealedCheckpoint);
  let pending = initialState.pendingAssistantMessage;
  return {
    feed(item) {
      pending = feedItemToHistoryStream(hasher, stream, pending, item);
    },
    flushAndFinalize() {
      pending = flushPendingAssistantToStream(stream, pending);
      return stream.finalize();
    },
    state() {
      return {
        sealedCheckpoint: stream.checkpoint(),
        pendingAssistantMessage: pending,
      };
    },
  };
};

export const advanceOpenAIResponsesCanonicalHistory = (
  hasher: IncrementalJsonHasher,
  initialState: OpenAIResponsesCanonicalHistoryState,
  items: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): OpenAIResponsesCanonicalHistoryState => {
  if (items.length === 0) return initialState;
  const cursor = createOpenAIResponsesCanonicalHistoryCursor(hasher, initialState);
  for (const item of items) cursor.feed(item);
  return cursor.state();
};

export const finalizeOpenAIResponsesCanonicalHistory = (
  hasher: IncrementalJsonHasher,
  state: OpenAIResponsesCanonicalHistoryState,
): string => {
  if (state.pendingAssistantMessage === null) {
    return hasher.finalize(state.sealedCheckpoint);
  }
  const stream = hasher.create(state.sealedCheckpoint);
  flushPendingAssistantToStream(stream, state.pendingAssistantMessage);
  return stream.finalize();
};
