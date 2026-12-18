import { CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY } from '../../../../constants.ts';
import {
  buildChatGPTClientMetadata,
  IDENTITY_MIRRORED_CLIENT_METADATA_KEYS,
  type ChatGPTRequestIdentity,
} from '../../../common/lib/codex-request.ts';
import { isTextValueNonEmpty, type TextValue } from '@floway-dev/json-shared';
import {
  toCompactPayloadShape,
  type CanonicalOpenAIResponsesPayload,
} from '@floway-dev/protocols/openai-responses';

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
export const injectChatGPTDefaultInstructions = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
  responsesLite: boolean,
): CanonicalOpenAIResponsesPayload<TText> => {
  const instructions = payload.instructions;
  if (!responsesLite && (instructions === undefined || instructions === null || !isTextValueNonEmpty(instructions))) {
    return { ...payload, instructions: "You're a helpful assistant." as TText };
  }
  return payload;
};

// ChatGPT backend rejects requests carrying any of these fields with a
// `Unsupported parameter: <name>` 4xx. They are regular OpenAI Responses API
// fields that the ChatGPT-subscription path does not honor. Source-protocol
// translators legitimately set max_output_tokens / temperature / top_p, so we
// strip them at the ChatGPT boundary rather than at translation time.
export const stripChatGPTUnsupportedFields = <TText extends TextValue = string>(
  payload: CanonicalOpenAIResponsesPayload<TText>,
): CanonicalOpenAIResponsesPayload<TText> => {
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

export const buildChatGPTOpenAIResponsesBody = (
  wire: CanonicalOpenAIResponsesPayload<TextValue>,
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

// WebSocket `response.create` payload for `/codex/responses`: omits HTTP-only
// `stream` / `stream_options` / `background`, pins `store: false`, and carries
// `ws_request_header_x_openai_internal_codex_responses_lite` inside per-turn
// `client_metadata` when targeting a Responses Lite model.
// https://github.com/openai/codex/blob/bdf9511ddee7a8c9eeaa70f4510b1773ad9f33bd/codex-rs/core/src/client.rs#L1286-L1291
// https://github.com/openresponses/openresponses/blob/92c12d96d7b61d6d15e2214daa5e9c6000ab6e1c/src/specifications/2026-04-24.mdx#L101-L180
export const buildChatGPTOpenAIResponsesWebSocketBody = (
  wire: CanonicalOpenAIResponsesPayload<TextValue>,
  upstreamModelId: string,
  identity: ChatGPTRequestIdentity,
  turnMetadataJson: string,
  callerClientMetadata: Record<string, unknown>,
  responsesLite: boolean,
): Record<string, unknown> => {
  const {
    stream: _stream,
    stream_options: _streamOptions,
    background: _background,
    ...rest
  } = wire;
  const callerExtras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(callerClientMetadata)) {
    if (!IDENTITY_MIRRORED_CLIENT_METADATA_KEYS.has(k)) callerExtras[k] = v;
  }
  const clientMetadata: Record<string, unknown> = {
    ...buildChatGPTClientMetadata(identity, turnMetadataJson),
    ...callerExtras,
  };
  if (responsesLite) {
    clientMetadata[CHATGPT_RESPONSES_LITE_CLIENT_METADATA_KEY] = 'true';
  }
  const body: Record<string, unknown> = {
    type: 'response.create',
    ...rest,
    model: upstreamModelId,
    store: false,
    client_metadata: clientMetadata,
  };
  if (body.prompt_cache_key === undefined) body.prompt_cache_key = identity.threadId;
  return body;
};

export const buildChatGPTOpenAIResponsesCompactBody = (
  wire: CanonicalOpenAIResponsesPayload<TextValue>,
  upstreamModelId: string,
): Record<string, unknown> => {
  const body: Record<string, unknown> = { ...toCompactPayloadShape(wire), model: upstreamModelId };
  for (const field of CHATGPT_COMPACT_EXTENSION_FIELDS) {
    const value = wire[field];
    if (value !== undefined) body[field] = value;
  }
  return body;
};
