import { buildChatGPTCodexHeaders, trimHttpHeader, type ChatGPTRequestIdentity } from './headers.ts';
import { isObject } from '../../../auth/guards.ts';
import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
  CHATGPT_OPENAI_RESPONSES_PATH,
  CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY,
} from '../../../constants.ts';
import { sha256JsonUuid, uuidV7 } from '../../../ids.ts';
import { chatgptModelUsesResponsesLite } from '../../../models.ts';
import {
  encodeChatGPTResponsesLiteRequest,
  type ChatGPTResponsesBody,
  type ChatGPTResponsesLiteRequest,
} from '../../../responses-lite.ts';
import type { HttpHeaders } from '@floway-dev/http';
import {
  toCompactPayloadShape,
  type CanonicalOpenAIResponsesCompactPayload,
  type CanonicalOpenAIResponsesInputItem,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import { encodeJsonBody, type UpstreamModel } from '@floway-dev/upstream';

// ChatGPT backend rejects requests carrying any of these OpenAI Responses API
// fields with `Unsupported parameter: <name>`.
export const CHATGPT_UNSUPPORTED_BODY_FIELDS = [
  'max_output_tokens',
  'temperature',
  'top_p',
  'frequency_penalty',
  'presence_penalty',
  'user',
  'metadata',
  'prompt_cache_retention',
  'safety_identifier',
  'stream_options',
] as const;

export interface ChatGPTCompactionTurnMetadata {
  readonly trigger: 'manual' | 'auto';
  readonly reason: 'user_requested' | 'context_limit';
  readonly implementation: 'responses_compact' | 'responses_compaction_v2';
  readonly phase: 'standalone_turn' | 'mid_turn';
  readonly strategy: 'memento';
}

export interface ChatGPTTurnMetadataOptions {
  readonly requestKind: 'turn' | 'compaction';
  readonly compaction?: ChatGPTCompactionTurnMetadata;
}

export const CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA: ChatGPTTurnMetadataOptions = {
  requestKind: 'compaction',
  compaction: {
    trigger: 'manual',
    reason: 'user_requested',
    implementation: 'responses_compaction_v2',
    phase: 'standalone_turn',
    strategy: 'memento',
  },
};

// Identity-mirror keys live on `identity` and are projected onto every surface
// (headers, body's `client_metadata`, body's `x-codex-turn-metadata` blob).
const IDENTITY_MIRRORED_TURN_METADATA_KEYS = new Set<string>([
  'installation_id', 'session_id', 'thread_id', 'turn_id', 'window_id',
]);

const IDENTITY_MIRRORED_CLIENT_METADATA_KEYS = new Set<string>([
  'x-codex-installation-id', 'session_id', 'thread_id', 'x-codex-window-id', 'turn_id', 'x-codex-turn-metadata',
]);

// Codex keeps the unbounded tool inventory in the body copy only so HTTP and
// WebSocket compatibility headers remain bounded:
// https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/responses_metadata.rs#L291-L300
const HEADER_OMITTED_TURN_METADATA_KEYS = new Set<string>(['tool_namespaces_info']);

// Codex's private compact endpoint accepts these create-only fields in addition
// to the public compact payload:
// https://github.com/openai/codex/blob/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/core/src/client.rs#L651-L678
const CHATGPT_COMPACT_EXTENSION_FIELDS = ['tools', 'parallel_tool_calls', 'reasoning', 'text'] as const;

// Standard ChatGPT-subscription models reject missing or empty `instructions`.
// Lite models accept an empty top-level field because base instructions live
// in a tagged developer input item when the caller supplies one.
// https://github.com/im4codes/imcodes/blob/5f769d933dfd679e3a4d670183b0384a1baf62cd/src/agent/providers/codex-sdk.ts#L560-L579
// https://github.com/openai/codex/blob/0462dcc062b822bb8fff16cc31ce6eeab69823b9/codex-rs/core/src/client.rs#L902-L938
export const injectDefaultInstructions = <T extends { readonly instructions?: string | null }>(
  payload: T,
  model: UpstreamModel,
): T => {
  const instructions = payload.instructions;
  if (!chatgptModelUsesResponsesLite(model) && (instructions === undefined || instructions === null || instructions === '')) {
    return { ...payload, instructions: "You're a helpful assistant." };
  }
  return payload;
};

export const stripUnsupportedFields = <T extends object>(payload: T): T => {
  const next: Record<string, unknown> = { ...(payload as unknown as Record<string, unknown>) };
  for (const key of CHATGPT_UNSUPPORTED_BODY_FIELDS) {
    delete next[key];
  }
  return next as unknown as T;
};

export const shapeChatGPTResponsesPayload = <
  T extends CanonicalOpenAIResponsesPayload | CanonicalOpenAIResponsesCompactPayload,
>(
  payload: T,
  model: UpstreamModel,
): T => stripUnsupportedFields(injectDefaultInstructions(payload, model));

export const stringField = (record: Record<string, unknown> | null, key: string): string | null => {
  if (record === null) return null;
  const value = record[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

const clientChatGPTClientMetadata = (body: unknown): Record<string, unknown> => {
  if (!isObject(body)) return {};
  const candidate = body.client_metadata;
  return isObject(candidate) ? candidate : {};
};

const parseClientTurnMetadataJson = (raw: string | null): Record<string, unknown> | null => {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// Resolve the body's `x-codex-turn-metadata` blob before the header so a
// long-lived WebSocket's frozen upgrade headers never outrank the current turn:
// https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/responses_metadata.rs#L184-L189
const callerTurnMetadata = (
  headers: HttpHeaders,
  clientMetadata: Record<string, unknown>,
): Record<string, unknown> | null =>
  parseClientTurnMetadataJson(stringField(clientMetadata, 'x-codex-turn-metadata'))
    ?? parseClientTurnMetadataJson(trimHttpHeader(headers, 'x-codex-turn-metadata'));

const isUserMessageItem = (item: CanonicalOpenAIResponsesInputItem): boolean =>
  item.type === 'message' && item.role === 'user';

const seedUpToFirstUserMessage = (
  input: readonly CanonicalOpenAIResponsesInputItem[],
): readonly CanonicalOpenAIResponsesInputItem[] | null => {
  const collected: CanonicalOpenAIResponsesInputItem[] = [];
  for (const item of input) {
    collected.push(item);
    if (isUserMessageItem(item)) return collected;
  }
  return null;
};

const deriveSessionIdFromInput = (body: ChatGPTResponsesBody): string | null => {
  const seed = seedUpToFirstUserMessage(body.input);
  if (seed === null) return null;
  const instructions = typeof body.instructions === 'string' ? body.instructions : '';
  return sha256JsonUuid(seed, `${instructions}\u0001`);
};

const buildChatGPTRequestIdentity = (
  headers: HttpHeaders,
  openaiDeviceId: string,
  body: ChatGPTResponsesBody,
  clientMetadata: Record<string, unknown>,
  clientTurnMetadata: Record<string, unknown> | null,
): ChatGPTRequestIdentity => {
  const sessionId = stringField(clientMetadata, 'session_id')
    ?? stringField(clientTurnMetadata, 'session_id')
    ?? trimHttpHeader(headers, 'session-id')
    ?? trimHttpHeader(headers, 'session_id')
    ?? deriveSessionIdFromInput(body)
    ?? uuidV7();
  const threadId = stringField(clientMetadata, 'thread_id')
    ?? stringField(clientTurnMetadata, 'thread_id')
    ?? trimHttpHeader(headers, 'thread-id')
    ?? sessionId;
  const clientRequestId = trimHttpHeader(headers, 'x-client-request-id') ?? threadId;
  const installationId = stringField(clientMetadata, 'x-codex-installation-id')
    ?? stringField(clientTurnMetadata, 'installation_id')
    ?? openaiDeviceId;
  const windowId = stringField(clientMetadata, 'x-codex-window-id')
    ?? stringField(clientTurnMetadata, 'window_id')
    ?? trimHttpHeader(headers, 'x-codex-window-id')
    ?? `${sessionId}:0`;
  const turnId = stringField(clientMetadata, 'turn_id')
    ?? stringField(clientTurnMetadata, 'turn_id')
    ?? uuidV7();
  return { installationId, sessionId, threadId, clientRequestId, turnId, windowId };
};

interface ChatGPTTurnMetadataJson {
  readonly body: string;
  readonly header: string;
}

const buildChatGPTTurnMetadataJson = (
  identity: ChatGPTRequestIdentity,
  options: ChatGPTTurnMetadataOptions,
  clientOverrides: Record<string, unknown> | null,
): ChatGPTTurnMetadataJson => {
  const turnMetadata: Record<string, unknown> = {
    installation_id: identity.installationId,
    session_id: identity.sessionId,
    thread_id: identity.threadId,
    turn_id: identity.turnId,
    window_id: identity.windowId,
    request_kind: options.requestKind,
  };
  if (options.compaction !== undefined) turnMetadata.compaction = options.compaction;
  if (clientOverrides !== null) {
    for (const [key, value] of Object.entries(clientOverrides)) {
      if (!IDENTITY_MIRRORED_TURN_METADATA_KEYS.has(key)) turnMetadata[key] = value;
    }
  }
  return {
    body: JSON.stringify(turnMetadata),
    header: JSON.stringify(Object.fromEntries(
      Object.entries(turnMetadata).filter(([key]) => !HEADER_OMITTED_TURN_METADATA_KEYS.has(key)),
    )),
  };
};

const buildChatGPTClientMetadata = (
  identity: ChatGPTRequestIdentity,
  turnMetadataJson: string,
): Record<string, string> => ({
  'x-codex-installation-id': identity.installationId,
  session_id: identity.sessionId,
  thread_id: identity.threadId,
  'x-codex-window-id': identity.windowId,
  turn_id: identity.turnId,
  'x-codex-turn-metadata': turnMetadataJson,
});

const buildChatGPTOpenAIResponsesBody = (
  wire: ChatGPTResponsesBody,
  modelKey: string,
  identity: ChatGPTRequestIdentity,
  turnMetadataJson: string,
): Record<string, unknown> => {
  const callerExtras: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(clientChatGPTClientMetadata(wire))) {
    if (!IDENTITY_MIRRORED_CLIENT_METADATA_KEYS.has(key)) callerExtras[key] = value;
  }
  const body: Record<string, unknown> = {
    ...wire,
    model: modelKey,
    store: false,
    stream: true,
    client_metadata: {
      ...buildChatGPTClientMetadata(identity, turnMetadataJson),
      ...callerExtras,
    },
  };
  if (body.prompt_cache_key === undefined) body.prompt_cache_key = identity.threadId;
  return body;
};

const buildChatGPTOpenAIResponsesCompactBody = (
  wire: ChatGPTResponsesBody,
  modelKey: string,
): Record<string, unknown> => {
  const body: Record<string, unknown> = { ...toCompactPayloadShape(wire), model: modelKey };
  for (const field of CHATGPT_COMPACT_EXTENSION_FIELDS) {
    const value = wire[field];
    if (value !== undefined) body[field] = value;
  }
  return body;
};

export interface PreparedChatGPTResponsesWireRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;
  readonly movedFields: ChatGPTResponsesLiteRequest['movedFields'];
}

export const prepareChatGPTResponsesWireRequest = (input: {
  readonly action: 'generate' | 'compact';
  readonly headers: HttpHeaders;
  readonly payload: CanonicalOpenAIResponsesPayload | CanonicalOpenAIResponsesCompactPayload;
  readonly model: UpstreamModel;
  readonly openaiDeviceId: string;
}): PreparedChatGPTResponsesWireRequest => {
  const shaped = shapeChatGPTResponsesPayload(input.payload, input.model);
  const { model: _ignoredModel, ...bodyWithoutModel } = shaped as CanonicalOpenAIResponsesPayload;
  const clientMetadata = { ...clientChatGPTClientMetadata(bodyWithoutModel) };
  delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
  const clientTurnMetadata = callerTurnMetadata(input.headers, clientMetadata);
  const identity = buildChatGPTRequestIdentity(
    input.headers,
    input.openaiDeviceId,
    bodyWithoutModel,
    clientMetadata,
    clientTurnMetadata,
  );
  const metadata: ChatGPTTurnMetadataOptions = input.action === 'compact'
    ? { requestKind: 'compaction' }
    : bodyWithoutModel.input.some(item => item.type === 'compaction_trigger')
      ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
      : { requestKind: 'turn' };
  const turnMetadataJson = buildChatGPTTurnMetadataJson(identity, metadata, clientTurnMetadata);
  const standard = { ...bodyWithoutModel, client_metadata: clientMetadata };
  const responsesLite = chatgptModelUsesResponsesLite(input.model);
  const encoded = responsesLite ? encodeChatGPTResponsesLiteRequest(standard, identity.threadId) : undefined;
  const wire = encoded?.body ?? standard;

  const wirePayload = input.action === 'compact'
    ? buildChatGPTOpenAIResponsesCompactBody(wire, input.model.id)
    : buildChatGPTOpenAIResponsesBody(wire, input.model.id, identity, turnMetadataJson.body);

  const wireHeaders = buildChatGPTCodexHeaders({
    accept: input.action === 'compact' ? 'application/json' : 'text/event-stream',
    identity,
    turnMetadataJson: turnMetadataJson.header,
    responsesLite,
  });

  return {
    url: `${CHATGPT_BACKEND_BASE}${input.action === 'compact' ? CHATGPT_OPENAI_RESPONSES_COMPACT_PATH : CHATGPT_OPENAI_RESPONSES_PATH}`,
    method: 'POST',
    headers: wireHeaders,
    body: encodeJsonBody(wirePayload),
    movedFields: encoded?.movedFields ?? {},
  };
};
