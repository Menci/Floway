import { readChatGPTUpstreamSnapshotConfig, type ChatGPTAccountIdentity } from '../../../config.ts';
import {
  CHATGPT_CLI_VERSION,
  CHATGPT_OPENAI_RESPONSES_WS_BETA_HEADER,
  CHATGPT_ORIGINATOR,
  CHATGPT_RESPONSES_LITE_HEADER,
  CHATGPT_USER_AGENT,
} from '../../../constants.ts';
import { contentSessionId, uuidV7 } from '../../../ids.ts';
import {
  findChatGPTAccountIndex,
  readChatGPTUpstreamState,
  type ChatGPTAccountCredential,
} from '../../../state.ts';
import {
  isTextValue,
  isTextValueNonEmpty,
  type TextValue,
} from '@floway-dev/json-shared';
import {
  getHeader,
  type Err,
  type HttpHeaderEntry,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { OpenAIErrorBodyEx } from '@floway-dev/protocols/common';
import type {
  CanonicalOpenAIResponsesInputItem,
  IncrementalByteHasher,
} from '@floway-dev/protocols/openai-responses';
import {
  protocolError,
  type OperationError,
  type UpstreamSnapshot,
  type UpstreamStateRepo,
} from '@floway-dev/upstream';
import { isObject } from '@floway-dev/upstream-chatgpt-shared';

const utf8Decoder = new TextDecoder();

export interface ChatGPTActiveAccount {
  readonly identity: ChatGPTAccountIdentity;
  readonly account: ChatGPTAccountCredential;
}

// Re-read upstream state on every request rather than caching it across calls:
// refresh-token rotation, terminal-state transitions, and operator re-imports
// must all be visible to the next in-flight request.
export const readChatGPTActiveAccount = async (
  repo: UpstreamStateRepo,
  upstream: UpstreamSnapshot,
): Promise<ChatGPTActiveAccount> => {
  const identity = readChatGPTUpstreamSnapshotConfig(upstream).accounts[0];
  const fresh = await repo.getById(upstream.id);
  if (!fresh) throw new Error(`ChatGPT upstream ${upstream.id} disappeared mid-request`);
  const state = readChatGPTUpstreamState(fresh.state);
  const accountIndex = findChatGPTAccountIndex(state, identity.chatgptAccountId);
  if (accountIndex < 0) {
    throw new Error(`ChatGPT upstream ${upstream.id} state has no credential for account ${identity.chatgptAccountId}`);
  }
  return { identity, account: state.accounts[accountIndex]! };
};

export interface ChatGPTRequestIdentity {
  readonly installationId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly clientRequestId: string;
  readonly turnId: string;
  readonly windowId: string;
}

export interface ChatGPTTurnMetadataSerialized {
  readonly body: string;
  readonly header: string;
}

export interface ChatGPTResponsesRequestContext {
  readonly identity: ChatGPTRequestIdentity;
  readonly clientMetadata: Record<string, unknown>;
  readonly turnMetadata: ChatGPTTurnMetadataSerialized;
  readonly responsesLite: boolean;
}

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

export const trimHeader = (headers: HttpHeaders, name: string): string | null => {
  const raw = getHeader(headers, name);
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const stringField = (record: Record<string, unknown> | null, key: string): string | null => {
  if (record === null) return null;
  const value = record[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const clientChatGPTClientMetadata = (body: unknown): Record<string, unknown> => {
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

// Codex owns one metadata snapshot per turn and projects it onto three
// surfaces — the request headers, the body's flat `client_metadata` keys, and
// the body's `client_metadata["x-codex-turn-metadata"]` blob — with the blob
// declared canonical and the other two declared "compatibility projections of
// this snapshot, not separate sources of truth":
// https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/responses_metadata.rs#L184-L189
//
// Only the body surfaces are rebuilt per turn on every transport; WebSocket
// handshakes freeze headers for the life of the socket, so resolve the body
// first and keep the header as the fallback.
export const callerTurnMetadata = (
  headers: HttpHeaders,
  clientMetadata: Record<string, unknown>,
): Record<string, unknown> | null =>
  parseClientTurnMetadataJson(stringField(clientMetadata, 'x-codex-turn-metadata'))
    ?? parseClientTurnMetadataJson(trimHeader(headers, 'x-codex-turn-metadata'));

// Identity-mirror keys live on `identity` and are projected onto every
// surface (headers, body's `client_metadata`, body's `x-codex-turn-metadata`
// blob). Drop them from caller spreads so a caller cannot force projections
// to disagree.
const IDENTITY_MIRRORED_TURN_METADATA_KEYS = new Set<string>([
  'installation_id', 'session_id', 'thread_id', 'turn_id', 'window_id',
]);

export const IDENTITY_MIRRORED_CLIENT_METADATA_KEYS = new Set<string>([
  'x-codex-installation-id', 'session_id', 'thread_id', 'x-codex-window-id', 'turn_id', 'x-codex-turn-metadata',
]);

// The blob rides both the body and a header. Codex keeps the unbounded tool
// inventory in the body copy only, "so HTTP and WebSocket compatibility
// headers remain bounded":
// https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/responses_metadata.rs#L291-L300
const HEADER_OMITTED_TURN_METADATA_KEYS = new Set<string>(['tool_namespaces_info']);

const isUserMessageItem = (item: CanonicalOpenAIResponsesInputItem<TextValue>): boolean =>
  item.type === 'message' && item.role === 'user';

const seedUpToFirstUserMessage = (
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
): readonly CanonicalOpenAIResponsesInputItem<TextValue>[] | null => {
  const collected: CanonicalOpenAIResponsesInputItem<TextValue>[] = [];
  for (const item of input) {
    collected.push(item);
    if (isUserMessageItem(item)) return collected;
  }
  return null;
};

// Hash caller `instructions` + every item up to and including the first user
// message so stateless callers that replay full conversation history receive
// a stable session id for chatgpt.com prompt caching. Runs BEFORE Standard
// default instructions are injected so Standard and Lite models derive
// identical session IDs for identical caller inputs.
const deriveSessionIdFromInput = (
  prefixHasher: IncrementalByteHasher | undefined,
  input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[],
  instructions: unknown,
): string | null => {
  const seed = seedUpToFirstUserMessage(input);
  if (seed === null) return null;
  if (prefixHasher === undefined) {
    throw new Error('Deriving a ChatGPT session id requires the caller-scoped responses session hasher');
  }
  // An absent and an empty `instructions` derive the same id.
  const caller = isTextValue(instructions) && isTextValueNonEmpty(instructions) ? instructions : null;
  return contentSessionId(prefixHasher, [caller, seed]);
};

export const buildChatGPTRequestIdentity = (args: {
  readonly headers: HttpHeaders;
  readonly openaiDeviceId: string;
  readonly input: readonly CanonicalOpenAIResponsesInputItem<TextValue>[];
  readonly instructions: unknown;
  readonly clientMetadata: Record<string, unknown>;
  readonly clientTurnMetadata: Record<string, unknown> | null;
  readonly prefixHasher: IncrementalByteHasher | undefined;
}): ChatGPTRequestIdentity => {
  const { headers, openaiDeviceId, input, instructions, clientMetadata, clientTurnMetadata, prefixHasher } = args;
  const sessionId = stringField(clientMetadata, 'session_id')
    ?? stringField(clientTurnMetadata, 'session_id')
    ?? trimHeader(headers, 'session-id')
    ?? trimHeader(headers, 'session_id')
    ?? deriveSessionIdFromInput(prefixHasher, input, instructions)
    ?? uuidV7();
  const threadId = stringField(clientMetadata, 'thread_id')
    ?? stringField(clientTurnMetadata, 'thread_id')
    ?? trimHeader(headers, 'thread-id')
    ?? sessionId;
  // Codex has no `client_metadata` counterpart for `x-client-request-id`:
  // https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/codex-api/src/endpoint/responses.rs#L87-L91
  // https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/client.rs#L1134-L1136
  const clientRequestId = trimHeader(headers, 'x-client-request-id') ?? threadId;
  const installationId = stringField(clientMetadata, 'x-codex-installation-id')
    ?? stringField(clientTurnMetadata, 'installation_id')
    ?? openaiDeviceId;
  // Codex advances the window on every auto-compaction (`{thread_id}:{window}`):
  // https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/session/mod.rs#L3684-L3689
  const windowId = stringField(clientMetadata, 'x-codex-window-id')
    ?? stringField(clientTurnMetadata, 'window_id')
    ?? trimHeader(headers, 'x-codex-window-id')
    ?? `${threadId}:0`;
  const turnId = stringField(clientMetadata, 'turn_id')
    ?? stringField(clientTurnMetadata, 'turn_id')
    ?? uuidV7();
  return { installationId, sessionId, threadId, clientRequestId, turnId, windowId };
};

const buildChatGPTTurnMetadata = (
  identity: ChatGPTRequestIdentity,
  options: ChatGPTTurnMetadataOptions,
  clientOverrides: Record<string, unknown> | null,
): Record<string, unknown> => {
  const base: Record<string, unknown> = {
    installation_id: identity.installationId,
    session_id: identity.sessionId,
    thread_id: identity.threadId,
    turn_id: identity.turnId,
    window_id: identity.windowId,
    request_kind: options.requestKind,
  };
  if (options.compaction !== undefined) base.compaction = options.compaction;
  if (clientOverrides === null) return base;
  for (const [k, v] of Object.entries(clientOverrides)) {
    if (!IDENTITY_MIRRORED_TURN_METADATA_KEYS.has(k)) base[k] = v;
  }
  return base;
};

export const buildChatGPTTurnMetadataJson = (
  identity: ChatGPTRequestIdentity,
  options: ChatGPTTurnMetadataOptions,
  clientOverrides: Record<string, unknown> | null,
) => {
  const turnMetadata = buildChatGPTTurnMetadata(identity, options, clientOverrides);
  return {
    body: JSON.stringify(turnMetadata),
    header: JSON.stringify(Object.fromEntries(
      Object.entries(turnMetadata).filter(([key]) => !HEADER_OMITTED_TURN_METADATA_KEYS.has(key)),
    )),
  };
};

export const buildChatGPTClientMetadata = (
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

export const buildCodexWireHeaders = (args: {
  readonly accept: string;
  readonly identity: ChatGPTRequestIdentity;
  readonly turnMetadataJson: string | null;
  readonly responsesLite: boolean;
}): HttpHeaders => {
  const headers: HttpHeaderEntry[] = [
    ['originator', CHATGPT_ORIGINATOR],
    ['user-agent', CHATGPT_USER_AGENT],
    ['version', CHATGPT_CLI_VERSION],
    ['accept', args.accept],
    ['content-type', 'application/json'],
    ['session-id', args.identity.sessionId],
    ['thread-id', args.identity.threadId],
    ['x-client-request-id', args.identity.clientRequestId],
    ['x-codex-window-id', args.identity.windowId],
  ];
  if (args.turnMetadataJson !== null) {
    headers.push(['x-codex-turn-metadata', args.turnMetadataJson]);
  }
  if (args.responsesLite) {
    headers.push([CHATGPT_RESPONSES_LITE_HEADER, 'true']);
  }
  return headers;
};

// WebSocket 101 upgrade handshake headers for `/codex/responses`.
// Omits `accept` and `content-type` (RFC 6455 GET upgrade) and sets
// `OpenAI-Beta: responses_websockets=2026-02-06`.
// https://github.com/openai/codex/blob/bdf9511ddee7a8c9eeaa70f4510b1773ad9f33bd/codex-rs/core/src/client.rs#L1857-L1892
export const buildCodexWebSocketWireHeaders = (args: {
  readonly identity: ChatGPTRequestIdentity;
  readonly turnMetadataJson: string | null;
  readonly responsesLite: boolean;
}): HttpHeaders => {
  const headers: HttpHeaderEntry[] = [
    ['originator', CHATGPT_ORIGINATOR],
    ['user-agent', CHATGPT_USER_AGENT],
    ['version', CHATGPT_CLI_VERSION],
    ['openai-beta', CHATGPT_OPENAI_RESPONSES_WS_BETA_HEADER],
    ['session-id', args.identity.sessionId],
    ['thread-id', args.identity.threadId],
    ['x-client-request-id', args.identity.clientRequestId],
    ['x-codex-window-id', args.identity.windowId],
  ];
  if (args.turnMetadataJson !== null) {
    headers.push(['x-codex-turn-metadata', args.turnMetadataJson]);
  }
  if (args.responsesLite) {
    headers.push([CHATGPT_RESPONSES_LITE_HEADER, 'true']);
  }
  return headers;
};

const extractChatGPTErrorFromJson = (
  value: unknown,
): { readonly code: string | null; readonly message: string } => {
  const root = isObject(value) ? value : null;
  let code: string | null = null;
  let nestedMessage: string | null = null;
  if (typeof root?.error === 'string') {
    code = root.error;
  } else if (isObject(root?.error)) {
    if (typeof root.error.code === 'string') code = root.error.code;
    if (typeof root.error.message === 'string') nestedMessage = root.error.message;
  } else if (root?.type === 'error') {
    if (typeof root.code === 'string') code = root.code;
    if (typeof root.message === 'string') nestedMessage = root.message;
  }
  const detail = typeof root?.detail === 'string' ? root.detail : null;
  const fallback = JSON.stringify(value) ?? '';
  const message = nestedMessage ?? detail ?? code ?? fallback.slice(0, 256);
  return { code, message };
};

// Parses both `{ error: "<code-string>" }` and `{ error: { code, message } }`
// shapes (plus flat error objects, top-level `.detail`, and raw-text fallback)
// from a decoded OperationError.
export const parseChatGPTUpstreamError = (
  error: OperationError<unknown>,
): { readonly code: string | null; readonly message: string } => {
  switch (error.kind) {
  case 'protocol':
    return extractChatGPTErrorFromJson(error.error);
  case 'raw':
    switch (error.body.kind) {
    case 'none':
      return { code: null, message: '' };
    case 'text':
      return { code: null, message: error.body.text.slice(0, 256) };
    case 'bytes':
      return { code: null, message: utf8Decoder.decode(error.body.bytes).slice(0, 256) };
    case 'json':
      return extractChatGPTErrorFromJson(error.body.value);
    }
  case 'transport':
    return { code: null, message: error.error.message };
  case 'aborted':
    return { code: null, message: '' };
  }
};

export const chatgptSynthetic503 = (message: string): Err<OperationError<OpenAIErrorBodyEx>> =>
  protocolError(503, { error: { type: 'chatgpt_upstream_unavailable', message } });
