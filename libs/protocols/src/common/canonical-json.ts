import { isRawNumber } from './json.ts';
import {
  isLazyText,
  writeJsonStringContent,
  type ExternalBlobRef,
  type TextValue,
} from './lazy-text.ts';

export interface CanonicalJsonSink {
  writeText(text: string): void;
  writeBlob(blob: ExternalBlobRef): void;
}

declare const INCREMENTAL_JSON_HASH_CHECKPOINT: unique symbol;

// Opaque checkpoint emitted by an `IncrementalJsonHasher` so protocol and
// upstream code can buffer precomputed field/part digests and resume prefix
// hashing without depending on any specific hash primitive.
export interface IncrementalJsonHashCheckpoint {
  readonly [INCREMENTAL_JSON_HASH_CHECKPOINT]: unknown;
}

export interface IncrementalJsonHashStream extends CanonicalJsonSink {
  writeCheckpoint(checkpoint: IncrementalJsonHashCheckpoint): void;
  checkpoint(): IncrementalJsonHashCheckpoint;
  finalize(): string;
}

export interface IncrementalJsonHasher {
  create(initial?: IncrementalJsonHashCheckpoint): IncrementalJsonHashStream;
  finalize(checkpoint: IncrementalJsonHashCheckpoint): string;
}

export const isJsonOmittedValue = (value: unknown): boolean =>
  value === undefined || typeof value === 'function' || typeof value === 'symbol';

export const writeCanonicalJsonString = (value: TextValue, sink: CanonicalJsonSink): void => {
  sink.writeText('"');
  if (typeof value === 'string') {
    writeJsonStringContent(value, chunk => {
      sink.writeText(chunk);
    });
  } else {
    for (const chunk of value.chunks) {
      if (chunk.kind === 'inline') {
        writeJsonStringContent(chunk.text, part => {
          sink.writeText(part);
        });
      } else {
        sink.writeBlob(chunk.blob);
      }
    }
  }
  sink.writeText('"');
};

export const writeCanonicalJsonObject = (
  obj: Readonly<Record<string, unknown>>,
  sink: CanonicalJsonSink,
  keepKey?: (key: string, value: unknown) => boolean,
  writeValue?: (key: string, value: unknown, sink: CanonicalJsonSink) => void,
): void => {
  const keys = Object.keys(obj);
  if (keys.length > 1) keys.sort();
  sink.writeText('{');
  let first = true;
  for (const key of keys) {
    const entry = obj[key];
    if (isJsonOmittedValue(entry)) continue;
    if (keepKey !== undefined && !keepKey(key, entry)) continue;
    if (!first) sink.writeText(',');
    first = false;
    writeCanonicalJsonString(key, sink);
    sink.writeText(':');
    if (writeValue !== undefined) {
      writeValue(key, entry, sink);
    } else {
      writeCanonicalJson(entry, sink);
    }
  }
  sink.writeText('}');
};

// Streams deterministic key-sorted JSON directly from immutable JS values
// (including O(1) `LazyText` blob refs) without allocating cloned objects,
// mutating keys, or creating generator frames.
export const writeCanonicalJson = (value: unknown, sink: CanonicalJsonSink): void => {
  if (typeof value === 'string' || isLazyText(value)) {
    writeCanonicalJsonString(value, sink);
    return;
  }
  if (typeof value === 'number') {
    sink.writeText(Number.isFinite(value) ? String(value) : 'null');
    return;
  }
  if (isRawNumber(value)) {
    sink.writeText((value as { readonly rawJSON: string }).rawJSON);
    return;
  }
  if (typeof value === 'boolean') {
    sink.writeText(value ? 'true' : 'false');
    return;
  }
  if (value === null || typeof value !== 'object') {
    sink.writeText('null');
    return;
  }
  if (Array.isArray(value)) {
    sink.writeText('[');
    for (let index = 0; index < value.length; index++) {
      if (index > 0) sink.writeText(',');
      const entry = value[index];
      if (isJsonOmittedValue(entry)) {
        sink.writeText('null');
      } else {
        writeCanonicalJson(entry, sink);
      }
    }
    sink.writeText(']');
    return;
  }
  writeCanonicalJsonObject(value as Readonly<Record<string, unknown>>, sink);
};
