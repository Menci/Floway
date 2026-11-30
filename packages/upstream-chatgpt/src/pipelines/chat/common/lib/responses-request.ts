import { isObject } from '../../../../auth/guards.ts';
import { CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY } from '../../../../constants.ts';
import { sha256JsonUuid, uuidV7 } from '../../../../ids.ts';
import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  encodeChatGPTResponsesLiteRequest,
  type ChatGPTResponsesBody,
  type ChatGPTResponsesLiteRequest,
} from '../../../../responses-lite.ts';
import { stringField, trimHeader, type ChatGPTRequestIdentity } from '../../../common/lib/request.ts';
import {
  toCompactPayloadShape,
  type CanonicalOpenAIResponsesInputItem,
  type OpenAIResponsesPromptCacheOptions,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModelSnapshot } from '@floway-dev/upstream';

type ChatGPTResponsesWireBody = ChatGPTResponsesBody<OpenAIResponsesPromptCacheOptions | null>;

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

// Standard ChatGPT-subscription models require nonempty instructions. Lite
// carries the caller's instructions in a tagged developer input item.
// https://github.com/im4codes/imcodes/blob/5f769d933dfd679e3a4d670183b0384a1baf62cd/src/agent/providers/codex-sdk.ts#L560-L579
// https://github.com/openai/codex/blob/0462dcc062b822bb8fff16cc31ce6eeab69823b9/codex-rs/core/src/client.rs#L902-L938
export const withDefaultInstructions = <Payload extends { instructions?: string | null }>(
  payload: Payload,
  model: Pick<UpstreamModelSnapshot, 'id' | 'upstreamData'>,
): Payload => !chatgptModelUsesResponsesLite(model) && (payload.instructions == null || payload.instructions === '')
  ? { ...payload, instructions: "You're a helpful assistant." }
  : payload;

// The subscription backend's Codex client rejects these OpenAI Responses
// fields with `Unsupported parameter`.
// https://github.com/openai/codex/blob/b1e72963c3b71a9265a551e54beff078384efed9/codex-rs/core/src/client.rs#L876-L1000
const CHATGPT_UNSUPPORTED_BODY_FIELDS = [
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

export const withoutUnsupportedFields = <Payload extends object>(payload: Payload): Payload => {
  const next = { ...payload };
  for (const key of CHATGPT_UNSUPPORTED_BODY_FIELDS) Reflect.deleteProperty(next, key);
  return next;
};

const clientChatGPTClientMetadata = (body: unknown): Record<string, unknown> => {
  if (!isObject(body)) return {};
  const candidate = body.client_metadata;
  return isObject(candidate) ? candidate : {};
};

const parseClientTurnMetadataJson = (raw: string | null): Record<string, unknown> | null => {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

// Codex owns one metadata snapshot per turn and projects it onto three
// surfaces — the request headers, the body's flat `client_metadata` keys, and
// the body's `client_metadata["x-codex-turn-metadata"]` blob — with the blob
// declared canonical:
// https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/responses_metadata.rs#L184-L189
//
// Only the body surfaces are rebuilt per turn on every transport (WebSocket
// handshake headers stay frozen across turns). Resolve body first, then header.
const callerTurnMetadata = (opts: { headers: Headers }, clientMetadata: Record<string, unknown>): Record<string, unknown> | null =>
  parseClientTurnMetadataJson(stringField(clientMetadata, 'x-codex-turn-metadata'))
    ?? parseClientTurnMetadataJson(trimHeader(opts.headers, 'x-codex-turn-metadata'));

const IDENTITY_MIRRORED_TURN_METADATA_KEYS: ReadonlySet<string> = new Set([
  'installation_id', 'session_id', 'thread_id', 'turn_id', 'window_id',
]);

const IDENTITY_MIRRORED_CLIENT_METADATA_KEYS: ReadonlySet<string> = new Set([
  'x-codex-installation-id', 'session_id', 'thread_id', 'x-codex-window-id', 'turn_id', 'x-codex-turn-metadata',
]);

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

// Hash `instructions` + items up to the first user message so stateless
// callers re-sending conversation history get a stable session ID for
// chatgpt.com prompt caching.
const deriveSessionIdFromInput = (body: ChatGPTResponsesWireBody): string | null => {
  const seed = seedUpToFirstUserMessage(body.input);
  if (seed === null) return null;
  const instructions = typeof body.instructions === 'string' ? body.instructions : '';
  return sha256JsonUuid(seed, `${instructions}\u0001`);
};

const buildChatGPTRequestIdentity = (
  opts: { headers: Headers; installationId: string },
  body: ChatGPTResponsesWireBody,
  clientMetadata: Record<string, unknown>,
  clientTurnMetadata: Record<string, unknown> | null,
): ChatGPTRequestIdentity => {
  const sessionId = stringField(clientMetadata, 'session_id')
    ?? stringField(clientTurnMetadata, 'session_id')
    ?? trimHeader(opts.headers, 'session-id')
    ?? trimHeader(opts.headers, 'session_id')
    ?? deriveSessionIdFromInput(body)
    ?? uuidV7();
  const threadId = stringField(clientMetadata, 'thread_id')
    ?? stringField(clientTurnMetadata, 'thread_id')
    ?? trimHeader(opts.headers, 'thread-id')
    ?? sessionId;
  // https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/codex-api/src/endpoint/responses.rs#L87-L91
  // https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/client.rs#L1134-L1136
  const clientRequestId = trimHeader(opts.headers, 'x-client-request-id') ?? threadId;
  const installationId = stringField(clientMetadata, 'x-codex-installation-id')
    ?? stringField(clientTurnMetadata, 'installation_id')
    ?? opts.installationId;
  // https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/session/mod.rs#L3684-L3689
  const windowId = stringField(clientMetadata, 'x-codex-window-id')
    ?? stringField(clientTurnMetadata, 'window_id')
    ?? trimHeader(opts.headers, 'x-codex-window-id')
    ?? `${sessionId}:0`;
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

// Keep the unbounded tool inventory in the body copy only so headers remain bounded.
// https://github.com/openai/codex/blob/a16863f8704831d13e041ed7dba2c4a57a2a940b/codex-rs/core/src/responses_metadata.rs#L291-L300
const HEADER_OMITTED_TURN_METADATA_KEYS: ReadonlySet<string> = new Set(['tool_namespaces_info']);

interface ChatGPTTurnMetadataJson {
  readonly body: string;
  readonly header: string;
}

const buildChatGPTTurnMetadataJson = (
  identity: ChatGPTRequestIdentity,
  options: ChatGPTTurnMetadataOptions,
  clientOverrides: Record<string, unknown> | null,
): ChatGPTTurnMetadataJson => {
  const turnMetadata = buildChatGPTTurnMetadata(identity, options, clientOverrides);
  return {
    body: JSON.stringify(turnMetadata),
    header: JSON.stringify(Object.fromEntries(
      Object.entries(turnMetadata).filter(([key]) => !HEADER_OMITTED_TURN_METADATA_KEYS.has(key)),
    )),
  };
};

const buildChatGPTClientMetadata = (identity: ChatGPTRequestIdentity, turnMetadataJson: string): Record<string, string> => ({
  'x-codex-installation-id': identity.installationId,
  session_id: identity.sessionId,
  thread_id: identity.threadId,
  'x-codex-window-id': identity.windowId,
  turn_id: identity.turnId,
  'x-codex-turn-metadata': turnMetadataJson,
});

const buildChatGPTOpenAIResponsesBody = (
  wire: ChatGPTResponsesWireBody,
  modelKey: string,
  identity: ChatGPTRequestIdentity,
  turnMetadataJson: string,
): Record<string, unknown> => {
  const callerExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(clientChatGPTClientMetadata(wire))) {
    if (!IDENTITY_MIRRORED_CLIENT_METADATA_KEYS.has(k)) callerExtras[k] = v;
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

// Codex's private compact endpoint accepts these create-only fields in addition
// to the public compact payload. Encode before projecting so tool and
// instruction carriers reach the wire.
// https://github.com/openai/codex/blob/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/core/src/client.rs#L651-L678
const CHATGPT_COMPACT_EXTENSION_FIELDS = ['tools', 'parallel_tool_calls', 'reasoning', 'text'] as const;

const buildChatGPTOpenAIResponsesCompactBody = (
  wire: ChatGPTResponsesWireBody,
  modelKey: string,
): Record<string, unknown> => {
  const { prompt_cache_options, ...rest } = wire;
  const standard = toCompactPayloadShape({
    ...rest,
    ...(prompt_cache_options == null ? {} : { prompt_cache_options }),
  });
  const body: Record<string, unknown> = {
    ...standard,
    ...(prompt_cache_options === null ? { prompt_cache_options } : {}),
    model: modelKey,
  };
  for (const field of CHATGPT_COMPACT_EXTENSION_FIELDS) {
    const value = wire[field];
    if (value !== undefined) body[field] = value;
  }
  return body;
};

export interface PreparedChatGPTResponsesRequest {
  readonly identity: ChatGPTRequestIdentity;
  readonly turnMetadataJson: ChatGPTTurnMetadataJson;
  readonly responsesLite: boolean;
  readonly movedFields: ChatGPTResponsesLiteRequest['movedFields'];
  readonly body: Record<string, unknown>;
}

export const prepareChatGPTResponsesRequest = (
  opts: {
    readonly body: ChatGPTResponsesWireBody;
    readonly headers: Headers;
    readonly model: Pick<UpstreamModelSnapshot, 'id' | 'upstreamData'>;
    readonly installationId: string;
  },
  action: 'generate' | 'compact',
): PreparedChatGPTResponsesRequest => {
  const clientMetadata = { ...clientChatGPTClientMetadata(opts.body) };
  delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
  const clientTurnMetadata = callerTurnMetadata(opts, clientMetadata);
  const identity = buildChatGPTRequestIdentity(opts, opts.body, clientMetadata, clientTurnMetadata);
  const metadata: ChatGPTTurnMetadataOptions = action === 'compact'
    ? { requestKind: 'compaction' }
    : opts.body.input.some(item => item.type === 'compaction_trigger')
      ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
      : { requestKind: 'turn' };
  const turnMetadataJson = buildChatGPTTurnMetadataJson(identity, metadata, clientTurnMetadata);
  const standard = { ...opts.body, client_metadata: clientMetadata };
  const responsesLite = chatgptModelUsesResponsesLite(opts.model);
  const encoded = responsesLite ? encodeChatGPTResponsesLiteRequest(standard, identity.threadId) : undefined;
  const wire = encoded?.body ?? standard;
  return {
    identity,
    turnMetadataJson,
    responsesLite,
    movedFields: encoded?.movedFields ?? {},
    body: action === 'compact'
      ? buildChatGPTOpenAIResponsesCompactBody(wire, opts.model.id)
      : buildChatGPTOpenAIResponsesBody(wire, opts.model.id, identity, turnMetadataJson.body),
  };
};
