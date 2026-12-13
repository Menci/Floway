import { type ReferenceableInputAssistantTurnFor } from './assistant-turn-types.ts';
import { ContentReference, type ReplayContent, type ContentReferenceSegment } from './types.ts';
import { parseJSONObject } from '../../shared/json/object.ts';
import { rawJSON } from '../../shared/json/raw-json.ts';
import { hashRoundTripContent } from '../hash.ts';
import type { InputAssistantTurnByProtocol, InputAssistantTurnFor } from '../input-assistant-turn.ts';
import {
  concatTextValues,
  containsLazyText,
  encodeHex,
  isTextValue,
  type TextValue,
} from '@floway-dev/protocols/common';

export type RestoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'missing-reference' };

interface IndexedReplayText {
  readonly text: string;
  readonly value: TextValue;
}

const referencedText = (
  payload: readonly ContentReferenceSegment[],
  referencedContentHashes: readonly Uint8Array[] | undefined,
  textsByHash: ReadonlyMap<string, IndexedReplayText>,
  preserveLazy: boolean,
): TextValue | undefined => {
  if (referencedContentHashes === undefined) throw new TypeError('Thin reference requires referenced contents');
  const parts: TextValue[] = [];
  for (const part of payload) {
    const index = Array.isArray(part) ? part[0] : part;
    const hash = referencedContentHashes[index];
    if (hash === undefined) throw new RangeError(`Referenced content hash index is out of bounds: ${index}`);
    const source = textsByHash.get(encodeHex(hash));
    if (source === undefined) return undefined;
    if (Array.isArray(part)) {
      parts.push(source.text.slice(part[1], part[2]));
    } else {
      parts.push(preserveLazy ? source.value : source.text);
    }
  }
  return concatTextValues(...parts);
};

const restoreValue = (
  value: unknown,
  referencedContentHashes: readonly Uint8Array[] | undefined,
  textsByHash: ReadonlyMap<string, IndexedReplayText>,
  preserveLazy = true,
): RestoreResult<unknown> => {
  if (rawJSON.isRawJSON(value) || value instanceof Uint8Array) return { ok: true, value };
  if (value instanceof ContentReference) {
    const text = referencedText(value.parts, referencedContentHashes, textsByHash, preserveLazy && value.kind === 'text');
    if (text === undefined) return { ok: false, reason: 'missing-reference' };
    return {
      ok: true,
      value: value.kind === 'text' ? text : parseJSONObject(text as string),
    };
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, child] of Object.entries(value)) {
      const resolved = restoreValue(
        child,
        referencedContentHashes,
        textsByHash,
        preserveLazy && key !== 'arguments' && key !== 'audioTranscription',
      );
      if (!resolved.ok) return resolved;
      if (resolved.value !== child) Reflect.set(value, key, resolved.value);
    }
  }
  return { ok: true, value };
};

/** Consumes the exclusively owned turn decoded by the sidecar codec. */
export function restoreAssistantTurn<Protocol extends keyof InputAssistantTurnByProtocol>(
  protocol: Protocol,
  candidates: readonly ReplayContent[],
  targetTurn: ReferenceableInputAssistantTurnFor<Protocol, ContentReference>,
  referencedContentHashes?: readonly Uint8Array[],
  rawCandidates?: undefined,
): Promise<RestoreResult<InputAssistantTurnFor<Protocol>>>;
export function restoreAssistantTurn<Protocol extends keyof InputAssistantTurnByProtocol>(
  protocol: Protocol,
  candidates: readonly ReplayContent[],
  targetTurn: ReferenceableInputAssistantTurnFor<Protocol, ContentReference>,
  referencedContentHashes: readonly Uint8Array[] | undefined,
  rawCandidates: readonly ReplayContent[] | undefined,
): Promise<RestoreResult<InputAssistantTurnFor<Protocol, TextValue>>>;
export async function restoreAssistantTurn<Protocol extends keyof InputAssistantTurnByProtocol>(
  _protocol: Protocol,
  candidates: readonly ReplayContent[],
  targetTurn: ReferenceableInputAssistantTurnFor<Protocol, ContentReference>,
  referencedContentHashes?: readonly Uint8Array[],
  rawCandidates?: readonly ReplayContent[],
): Promise<RestoreResult<InputAssistantTurnFor<Protocol, TextValue>>> {
  const textsByHash = new Map<string, IndexedReplayText>();
  if (referencedContentHashes !== undefined) {
    if (rawCandidates !== undefined && rawCandidates.length !== candidates.length) {
      throw new Error('Raw and unspilled replay candidate counts do not match');
    }
    for (const [index, candidate] of candidates.entries()) {
      if (containsLazyText(candidate)) {
        throw new TypeError('Replay candidate contains spilled LazyText; unspill before restoring');
      }
      const text = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
      if (text === undefined) throw new TypeError('Replay candidate is not JSON-serializable');
      const raw = rawCandidates?.[index];
      const value: TextValue = raw !== undefined && isTextValue(raw) ? raw : text;
      textsByHash.set(encodeHex(await hashRoundTripContent(text)), { text, value });
    }
  }
  const result = restoreValue(targetTurn, referencedContentHashes, textsByHash);
  return result.ok
    ? { ok: true, value: result.value as InputAssistantTurnFor<Protocol, TextValue> }
    : result;
}
