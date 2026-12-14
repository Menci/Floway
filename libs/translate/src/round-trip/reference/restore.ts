import { anthropicMessagesLazyRestoreSchema } from '../../protocols/anthropic-messages/as-target/assistant-turn.ts';
import { geminiGenerateContentLazyRestoreSchema } from '../../protocols/gemini-generate-content/as-target/assistant-turn.ts';
import { openaiChatCompletionsLazyRestoreSchema } from '../../protocols/openai-chat-completions/as-target/assistant-turn.ts';
import { openaiResponsesLazyRestoreSchema } from '../../protocols/openai-responses/as-target/assistant-turn.ts';
import { parseJSONObject } from '../../shared/json/object.ts';
import { rawJSON } from '../../shared/json/raw-json.ts';
import { hashRoundTripContent } from '../hash.ts';
import type { AssistantTurnProtocol, InputAssistantTurnByProtocol, InputAssistantTurnFor } from '../input-assistant-turn.ts';
import { type ReferenceableInputAssistantTurnFor } from './assistant-turn-types.ts';
import { ContentReference, type ContentReferenceSegment, type LazyRestoreSchema, type ReplayContent } from './types.ts';
import {
  concatTextValues,
  encodeHex,
  isTextValue,
  unspillLazyText,
  type LazyTextBlobStore,
  type TextValue,
} from '@floway-dev/protocols/common';

export type RestoreResult<T> =
  | { ok: true; value: T }
  | { ok: false; reason: 'missing-reference' };

export interface RestoreAssistantTurnOptions {
  readonly fileStore?: LazyTextBlobStore | undefined;
  readonly blobCache?: Map<string, Promise<string>> | undefined;
}

interface IndexedReplayText {
  readonly text: string;
  readonly value: TextValue;
}

const LAZY_RESTORE_SCHEMA_BY_PROTOCOL: Readonly<Record<AssistantTurnProtocol, LazyRestoreSchema>> = {
  anthropicMessages: anthropicMessagesLazyRestoreSchema,
  geminiGenerateContent: geminiGenerateContentLazyRestoreSchema,
  openaiChatCompletions: openaiChatCompletionsLazyRestoreSchema,
  openaiResponses: openaiResponsesLazyRestoreSchema,
};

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
  schema: LazyRestoreSchema | undefined,
): RestoreResult<unknown> => {
  if (rawJSON.isRawJSON(value) || value instanceof Uint8Array) return { ok: true, value };
  if (value instanceof ContentReference) {
    const allowLazy = schema === true || schema?.text === true;
    const text = referencedText(value.parts, referencedContentHashes, textsByHash, allowLazy && value.kind === 'text');
    if (text === undefined) return { ok: false, reason: 'missing-reference' };
    return {
      ok: true,
      value: value.kind === 'text' ? text : parseJSONObject(text as string),
    };
  }
  if (Array.isArray(value)) {
    const itemSchema = schema === true ? undefined : schema?.items;
    for (let index = 0; index < value.length; index++) {
      const child = value[index];
      const resolved = restoreValue(child, referencedContentHashes, textsByHash, itemSchema);
      if (!resolved.ok) return resolved;
      if (resolved.value !== child) value[index] = resolved.value;
    }
    return { ok: true, value };
  }
  if (typeof value === 'object' && value !== null) {
    const fieldSchemas = schema === true ? undefined : schema?.fields;
    for (const [key, child] of Object.entries(value)) {
      const resolved = restoreValue(child, referencedContentHashes, textsByHash, fieldSchemas?.[key]);
      if (!resolved.ok) return resolved;
      if (resolved.value !== child) Reflect.set(value, key, resolved.value);
    }
  }
  return { ok: true, value };
};

/** Consumes the exclusively owned turn decoded by the sidecar codec. */
export function restoreAssistantTurn<Protocol extends keyof InputAssistantTurnByProtocol>(
  protocol: Protocol,
  candidates: readonly ReplayContent<string>[],
  targetTurn: ReferenceableInputAssistantTurnFor<Protocol, ContentReference>,
  referencedContentHashes?: readonly Uint8Array[],
  options?: RestoreAssistantTurnOptions,
): Promise<RestoreResult<InputAssistantTurnFor<Protocol>>>;
export function restoreAssistantTurn<Protocol extends keyof InputAssistantTurnByProtocol>(
  protocol: Protocol,
  candidates: readonly ReplayContent[],
  targetTurn: ReferenceableInputAssistantTurnFor<Protocol, ContentReference>,
  referencedContentHashes?: readonly Uint8Array[],
  options?: RestoreAssistantTurnOptions,
): Promise<RestoreResult<InputAssistantTurnFor<Protocol, TextValue>>>;
export async function restoreAssistantTurn<Protocol extends keyof InputAssistantTurnByProtocol>(
  protocol: Protocol,
  candidates: readonly ReplayContent[],
  targetTurn: ReferenceableInputAssistantTurnFor<Protocol, ContentReference>,
  referencedContentHashes?: readonly Uint8Array[],
  options?: RestoreAssistantTurnOptions,
): Promise<RestoreResult<InputAssistantTurnFor<Protocol, TextValue>>> {
  const textsByHash = new Map<string, IndexedReplayText>();
  if (referencedContentHashes !== undefined) {
    for (const candidate of candidates) {
      const text = isTextValue(candidate)
        ? await unspillLazyText(candidate, options?.fileStore, options?.blobCache)
        : JSON.stringify(candidate);
      if (text === undefined) throw new TypeError('Replay candidate is not JSON-serializable');
      const value: TextValue = isTextValue(candidate) ? candidate : text;
      textsByHash.set(encodeHex(await hashRoundTripContent(text)), { text, value });
    }
  }
  const result = restoreValue(targetTurn, referencedContentHashes, textsByHash, LAZY_RESTORE_SCHEMA_BY_PROTOCOL[protocol]);
  return result.ok
    ? { ok: true, value: result.value as InputAssistantTurnFor<Protocol, TextValue> }
    : result;
}
