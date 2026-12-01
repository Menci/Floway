import {
  CHATGPT_CLI_VERSION,
  CHATGPT_ORIGINATOR,
  CHATGPT_RESPONSES_LITE_HEADER,
  CHATGPT_USER_AGENT,
} from '../../../constants.ts';
import { getHeader, type HttpHeaderEntry, type HttpHeaders } from '@floway-dev/http';

// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/requests/headers.rs#L5-L12
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/codex-api/src/endpoint/responses.rs#L87-L96
// https://github.com/openai/codex/blob/c607da9f371bb66a41cc772c6ddf1989d28137d3/codex-rs/core/src/responses_metadata.rs#L255-L270
// https://github.com/openai/codex/blob/bd8fc9adb93fa5bc0a69b396bd5ac78a5ec14487/codex-rs/codex-api/src/requests/headers.rs#L5-L16
// https://github.com/openai/codex/blob/646f7c0a91b8e327d263335da68ae8ef212895ce/codex-rs/ext/image-generation/src/backend.rs#L81-L89
export const CHATGPT_INBOUND_HEADER_ALLOWLIST = [
  'originator',
  'session-id',
  'session_id',
  'thread-id',
  'x-client-request-id',
  'x-codex-image-turn-id',
  'x-codex-turn-metadata',
  'x-codex-window-id',
] as const;

export interface ChatGPTRequestIdentity {
  readonly installationId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly clientRequestId: string;
  readonly turnId: string;
  readonly windowId: string;
}

export const trimHttpHeader = (headers: HttpHeaders, name: string): string | null => {
  const value = getHeader(headers, name)?.trim() ?? '';
  return value.length > 0 ? value : null;
};

export const buildChatGPTCodexHeaders = (input: {
  readonly accept: string;
  readonly identity: ChatGPTRequestIdentity;
  readonly turnMetadataJson: string | null;
  readonly responsesLite: boolean;
}): HttpHeaders => {
  const entries: HttpHeaderEntry[] = [
    ['originator', CHATGPT_ORIGINATOR],
    ['user-agent', CHATGPT_USER_AGENT],
    ['version', CHATGPT_CLI_VERSION],
    ['accept', input.accept],
    ['content-type', 'application/json'],
    ['session-id', input.identity.sessionId],
    ['thread-id', input.identity.threadId],
    ['x-client-request-id', input.identity.clientRequestId],
    ['x-codex-window-id', input.identity.windowId],
  ];
  if (input.turnMetadataJson !== null) {
    entries.push(['x-codex-turn-metadata', input.turnMetadataJson]);
  }
  if (input.responsesLite) {
    entries.push([CHATGPT_RESPONSES_LITE_HEADER, 'true']);
  }
  return entries;
};

export const buildChatGPTImageHeaders = (inboundHeaders: HttpHeaders, turnId: string): HttpHeaders => [
  ['originator', trimHttpHeader(inboundHeaders, 'originator') ?? CHATGPT_ORIGINATOR],
  ['user-agent', CHATGPT_USER_AGENT],
  ['version', CHATGPT_CLI_VERSION],
  ['accept', 'application/json'],
  ['content-type', 'application/json'],
  ['x-codex-image-turn-id', turnId],
];
