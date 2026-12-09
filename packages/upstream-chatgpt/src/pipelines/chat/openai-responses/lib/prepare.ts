import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_OPENAI_RESPONSES_COMPACT_PATH,
  CHATGPT_OPENAI_RESPONSES_PATH,
  CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY,
} from '../../../../constants.ts';
import { chatgptModelUsesResponsesLite } from '../../../../models.ts';
import {
  encodeChatGPTResponsesLiteRequest,
  type ChatGPTResponsesLiteRequest,
} from '../../../../responses-lite.ts';
import {
  buildChatGPTClientMetadata,
  buildChatGPTRequestIdentity,
  buildChatGPTTurnMetadataJson,
  buildCodexWireHeaders,
  callerTurnMetadata,
  CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA,
  clientChatGPTClientMetadata,
  IDENTITY_MIRRORED_CLIENT_METADATA_KEYS,
  type ChatGPTRequestIdentity,
  type ChatGPTTurnMetadataOptions,
} from '../../../common/lib/codex-request.ts';
import type { HttpHeaders } from '@floway-dev/pipeline';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  toCompactPayloadShape,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';
import type { UpstreamModel } from '@floway-dev/upstream';

export type ChatGPTResponsesOp = 'openaiResponses' | 'openaiResponsesCompact';

// Inbound hint headers consumed when deriving Codex session identity and turn
// metadata for `/codex/responses` and `/codex/responses/compact`.
export const CHATGPT_RESPONSES_ALLOWED_INBOUND_HEADERS = [
  'x-codex-turn-metadata',
  'session-id',
  'session_id',
  'thread-id',
  'x-client-request-id',
  'x-codex-window-id',
] as const;

// ChatGPT backend rejects requests carrying any of these fields with a
// `Unsupported parameter: <name>` 4xx. They are regular OpenAI Responses API
// fields that the ChatGPT-subscription path does not honor. Source-protocol
// translators legitimately set max_output_tokens / temperature / top_p, so we
// strip them at the ChatGPT boundary rather than at translation time.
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

// Codex's private compact endpoint accepts these create-only fields in addition
// to the public compact payload. Encode before projecting so tool and
// instruction carriers reach the wire.
// https://github.com/openai/codex/blob/3d2ee51ca2d5db578f328aa75e20aa22c0197c9a/codex-rs/core/src/client.rs#L651-L678
const CHATGPT_COMPACT_EXTENSION_FIELDS = ['tools', 'parallel_tool_calls', 'reasoning', 'text'] as const;

// Standard ChatGPT-subscription models reject missing or empty `instructions`.
// Lite models accept an empty top-level field because base instructions live
// in a tagged developer input item, when the caller supplies one.
// https://github.com/im4codes/imcodes/blob/5f769d933dfd679e3a4d670183b0384a1baf62cd/src/agent/providers/codex-sdk.ts#L560-L579
// https://github.com/openai/codex/blob/0462dcc062b822bb8fff16cc31ce6eeab69823b9/codex-rs/core/src/client.rs#L902-L938
export const injectChatGPTDefaultInstructions = (
  payload: CanonicalOpenAIResponsesPayload,
  responsesLite: boolean,
): CanonicalOpenAIResponsesPayload => {
  const instructions = payload.instructions;
  if (!responsesLite && (instructions === undefined || instructions === null || instructions === '')) {
    return { ...payload, instructions: "You're a helpful assistant." };
  }
  return payload;
};

export const stripChatGPTUnsupportedFields = (
  payload: CanonicalOpenAIResponsesPayload,
): CanonicalOpenAIResponsesPayload => {
  const {
    max_output_tokens: _maxOutputTokens,
    temperature: _temperature,
    top_p: _topP,
    frequency_penalty: _frequencyPenalty,
    presence_penalty: _presencePenalty,
    user: _user,
    metadata: _metadata,
    prompt_cache_retention: _promptCacheRetention,
    safety_identifier: _safetyIdentifier,
    stream_options: _streamOptions,
    ...rest
  } = payload;
  return rest;
};

const buildChatGPTOpenAIResponsesBody = (
  wire: CanonicalOpenAIResponsesPayload,
  upstreamModelId: string,
  identity: ChatGPTRequestIdentity,
  turnMetadataJson: string,
  callerClientMetadata: Record<string, unknown>,
): Record<string, unknown> => {
  const callerExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(callerClientMetadata)) {
    if (!IDENTITY_MIRRORED_CLIENT_METADATA_KEYS.has(k)) callerExtras[k] = v;
  }
  const body: Record<string, unknown> = {
    ...wire,
    model: upstreamModelId,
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
  wire: CanonicalOpenAIResponsesPayload,
  upstreamModelId: string,
): Record<string, unknown> => {
  const body: Record<string, unknown> = { ...toCompactPayloadShape(wire), model: upstreamModelId };
  for (const field of CHATGPT_COMPACT_EXTENSION_FIELDS) {
    const value = wire[field];
    if (value !== undefined) body[field] = value;
  }
  return body;
};

export interface PreparedChatGPTResponsesRequest {
  readonly url: string;
  readonly headers: HttpHeaders;
  readonly body: HttpRequestBody;
  readonly movedFields: ChatGPTResponsesLiteRequest['movedFields'];
}

export const prepareChatGPTResponsesRequest = (args: {
  readonly op: ChatGPTResponsesOp;
  readonly payload: CanonicalOpenAIResponsesPayload;
  readonly headers: HttpHeaders;
  readonly model: UpstreamModel;
  readonly openaiDeviceId: string;
}): PreparedChatGPTResponsesRequest => {
  const { op, payload, headers, model, openaiDeviceId } = args;
  const responsesLite = chatgptModelUsesResponsesLite(model);
  const action = op === 'openaiResponsesCompact' ? 'compact' : 'generate';

  const clientMetadata = { ...clientChatGPTClientMetadata(payload) };
  delete clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY];
  const clientTurnMetadata = callerTurnMetadata(headers, clientMetadata);

  // Derive deterministic session identity from the caller's unmodified
  // instructions ahead of Standard default-instruction injection so Standard
  // and Lite models hash identically when instructions are omitted.
  const identity = buildChatGPTRequestIdentity({
    headers,
    openaiDeviceId,
    input: payload.input,
    instructions: payload.instructions,
    clientMetadata,
    clientTurnMetadata,
  });

  const metadata: ChatGPTTurnMetadataOptions = action === 'compact'
    ? { requestKind: 'compaction' }
    : payload.input.some(item => item.type === 'compaction_trigger')
      ? CHATGPT_OPENAI_RESPONSES_COMPACTION_V2_TURN_METADATA
      : { requestKind: 'turn' };

  const turnMetadataJson = buildChatGPTTurnMetadataJson(identity, metadata, clientTurnMetadata);
  const stripped = stripChatGPTUnsupportedFields(payload);
  const shaped = injectChatGPTDefaultInstructions(stripped, responsesLite);

  const encoded = responsesLite ? encodeChatGPTResponsesLiteRequest(shaped, identity.threadId) : undefined;
  const wire = encoded?.body ?? shaped;

  const wireBody = action === 'compact'
    ? buildChatGPTOpenAIResponsesCompactBody(wire, model.id)
    : buildChatGPTOpenAIResponsesBody(wire, model.id, identity, turnMetadataJson.body, clientMetadata);

  return {
    url: `${CHATGPT_BACKEND_BASE}${action === 'compact' ? CHATGPT_OPENAI_RESPONSES_COMPACT_PATH : CHATGPT_OPENAI_RESPONSES_PATH}`,
    headers: buildCodexWireHeaders({
      accept: action === 'compact' ? 'application/json' : 'text/event-stream',
      identity,
      turnMetadataJson: turnMetadataJson.header,
      responsesLite,
    }),
    body: { kind: 'json', value: wireBody },
    movedFields: encoded?.movedFields ?? {},
  };
};
