import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import { v4 } from 'uuid';

import {
  buildBillingBlock,
  computeCcVersionFingerprint,
  DEFAULT_TEMPLATE_BLOCK,
  IDENTITY_BLOCK,
} from './system-blocks.ts';
import { isClaudeCodeShapedRequest } from '../../../../detection.ts';
import { CLAUDE_CLI_VERSION, pickClaudeCodeHeaders } from '../../../../headers.ts';
import type { ClaudeCodeUpstreamData } from '../../../../models.ts';
import { hasHeader, setHeader, type HttpHeaders } from '@floway-dev/http';
import {
  ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS,
  type AnthropicMessagesMessage,
  type AnthropicMessagesPayload,
  type AnthropicMessagesTextBlockParam,
} from '@floway-dev/protocols/anthropic-messages';
import {
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  type AnthropicMessagesRequestPayload,
  type UpstreamModel,
} from '@floway-dev/upstream';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages?beta=true';

// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L421-L444
export const CLAUDE_CODE_INBOUND_HEADER_ALLOWLIST = [
  'accept',
  /^x-stainless-(?:retry-count|timeout|lang|package-version|os|arch|runtime|runtime-version|helper-method)$/,
  'anthropic-dangerous-direct-browser-access',
  'anthropic-version',
  'x-app',
  'accept-language',
  'sec-fetch-mode',
  'user-agent',
  'content-type',
  'accept-encoding',
  'x-claude-code-session-id',
  'x-client-request-id',
] as const;

// Synthetic assistant turn closing the hoisted user/assistant pair. Matches
// sub2api `gateway_service.go:4486`:
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L4480-L4486
const SYNTHETIC_ACK = 'Understood. I will follow these instructions.';

// Anthropic enforces a maximum of 4 cache_control breakpoints across tools,
// system, and messages:
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
const ANTHROPIC_CACHE_BREAKPOINT_CAP = 4;

const textEncoder = new TextEncoder();

export const resolveClaudeCodeUpstreamModelId = (model: UpstreamModel): string => {
  const data = model.upstreamData as ClaudeCodeUpstreamData | undefined;
  return data?.upstreamModelId ?? model.upstreamModelId;
};

const sha256Hex = (input: string): string => bytesToHex(sha256(textEncoder.encode(input)));

const sha256Uuidv4 = (input: string): string => v4({ random: sha256(textEncoder.encode(input)) });

const firstUserMessageText = (messages: readonly AnthropicMessagesMessage[]): string => {
  for (const msg of messages) {
    if (msg.role !== 'user') continue;
    if (typeof msg.content === 'string') return msg.content;
    return msg.content
      .map(part => (part.type === 'text' ? part.text : ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
};

export const backfillRequiredFields = (
  payload: AnthropicMessagesPayload,
  model: UpstreamModel,
): AnthropicMessagesPayload => ({
  ...payload,
  max_tokens: payload.max_tokens ?? model.limits.max_output_tokens ?? ANTHROPIC_MESSAGES_FALLBACK_MAX_TOKENS,
  temperature: payload.temperature ?? 1,
});

// Must run BEFORE hoisting user system text so session_id derives from the
// caller's real first user message rather than the synthetic hoisted pair.
// https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/metadata_userid.go#L15
export const synthesizeMetadataUserId = (
  payload: AnthropicMessagesPayload,
  upstreamId: string,
): AnthropicMessagesPayload => {
  const existing = payload.metadata?.user_id;
  if (typeof existing === 'string' && existing.length > 0) return payload;
  const deviceId = sha256Hex(`claude-code-device:${upstreamId}`);
  const sessionId = sha256Uuidv4(`claude-code-session:${upstreamId}${firstUserMessageText(payload.messages)}`);
  const userId = JSON.stringify({ device_id: deviceId, account_uuid: '', session_id: sessionId });
  return {
    ...payload,
    metadata: { ...payload.metadata, user_id: userId },
  };
};

export const hoistUserSystemToMessages = (
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload => {
  const system: string | AnthropicMessagesTextBlockParam[] | undefined = payload.system;
  let captured = '';
  if (typeof system === 'string') {
    captured = system;
  } else if (system !== undefined) {
    captured = system
      .map(block => block.text)
      .filter(text => typeof text === 'string' && text.length > 0)
      .join('\n\n');
  }
  const { system: _omittedSystem, ...rest } = payload;
  if (captured === '') return rest;
  const synthetic: AnthropicMessagesMessage[] = [
    { role: 'user', content: [{ type: 'text', text: `[System Instructions]\n${captured}` }] },
    { role: 'assistant', content: [{ type: 'text', text: SYNTHETIC_ACK }] },
  ];
  return {
    ...rest,
    messages: [...synthetic, ...rest.messages],
  };
};

const countCacheBreakpoints = (payload: AnthropicMessagesPayload): number => {
  let count = 0;
  if (payload.tools) {
    for (const tool of payload.tools) {
      if ('cache_control' in tool && tool.cache_control) count++;
    }
  }
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (block.cache_control) count++;
    }
  }
  for (const message of payload.messages) {
    if (typeof message.content === 'string') continue;
    for (const block of message.content) {
      if ('cache_control' in block && block.cache_control) count++;
    }
  }
  return count;
};

export const injectDefaultTemplateBlock = (
  payload: AnthropicMessagesPayload,
): AnthropicMessagesPayload => {
  if (!Array.isArray(payload.system)) {
    throw new Error('Expected system to be an array before appending default template');
  }
  const callerBreakpoints = countCacheBreakpoints(payload);
  const templateBlock = callerBreakpoints >= ANTHROPIC_CACHE_BREAKPOINT_CAP
    ? { type: 'text' as const, text: DEFAULT_TEMPLATE_BLOCK.text }
    : DEFAULT_TEMPLATE_BLOCK;
  return {
    ...payload,
    system: [...payload.system, templateBlock],
  };
};

// Runs the ordered mimicry transforms for non-Claude-Code callers:
//   1. backfill max_tokens & temperature
//   2. synthesize metadata.user_id before system hoisting
//   3. hoist caller system text into messages
//   4. inject billing (post-hoist fingerprint), identity, and default template blocks
export const shapeUnshapedClaudeCodeBody = (
  payload: AnthropicMessagesPayload,
  model: UpstreamModel,
  upstreamId: string,
): AnthropicMessagesPayload => {
  const backfilled = backfillRequiredFields(payload, model);
  const withUserId = synthesizeMetadataUserId(backfilled, upstreamId);
  const hoisted = hoistUserSystemToMessages(withUserId);
  const fingerprint = computeCcVersionFingerprint(CLAUDE_CLI_VERSION, hoisted);
  const billingBlock = buildBillingBlock(CLAUDE_CLI_VERSION, fingerprint);
  const withBillingAndIdentity: AnthropicMessagesPayload = {
    ...hoisted,
    system: [billingBlock, IDENTITY_BLOCK],
  };
  return injectDefaultTemplateBlock(withBillingAndIdentity);
};

export interface PreparedClaudeCodeWireRequest {
  readonly url: string;
  readonly method: 'POST';
  readonly headers: HttpHeaders;
  readonly body: Uint8Array;
}

export const prepareClaudeCodeWireRequest = (input: {
  readonly headers: HttpHeaders;
  readonly payload: AnthropicMessagesRequestPayload;
  readonly model: UpstreamModel;
  readonly upstreamId: string;
}): PreparedClaudeCodeWireRequest => {
  const upstreamModelId = resolveClaudeCodeUpstreamModelId(input.model);
  const headersWithBeta = headersForAnthropicMessagesCall(input.headers, input.payload.anthropicBeta);
  const bodyForDetection: AnthropicMessagesPayload = { ...input.payload.body, model: input.model.id };
  const looksShaped = isClaudeCodeShapedRequest({
    headers: headersWithBeta,
    body: bodyForDetection,
  });

  if (looksShaped) {
    const wireHeaders = hasHeader(headersWithBeta, 'content-type')
      ? headersWithBeta
      : setHeader(headersWithBeta, 'content-type', 'application/json');
    const wireBody: AnthropicMessagesPayload = {
      ...input.payload.body,
      model: upstreamModelId,
      stream: true,
    };
    return {
      url: ANTHROPIC_MESSAGES_ENDPOINT,
      method: 'POST',
      headers: wireHeaders,
      body: encodeJsonBody(wireBody),
    };
  }

  const shapedBody = shapeUnshapedClaudeCodeBody(bodyForDetection, input.model, input.upstreamId);
  const wireBody: AnthropicMessagesPayload = {
    ...shapedBody,
    model: upstreamModelId,
    stream: true,
  };
  const wireHeaders: HttpHeaders = Object.entries(pickClaudeCodeHeaders(upstreamModelId));
  return {
    url: ANTHROPIC_MESSAGES_ENDPOINT,
    method: 'POST',
    headers: wireHeaders,
    body: encodeJsonBody(wireBody),
  };
};
