import {
  CHATGPT_BACKEND_BASE,
  CHATGPT_CLI_VERSION,
  CHATGPT_ORIGINATOR,
  CHATGPT_RESPONSES_LITE_HEADER,
  CHATGPT_USER_AGENT,
} from '../../../constants.ts';
import { uuidV7 } from '../../../ids.ts';
import type { HttpHeaders } from '@floway-dev/http';

export interface ChatGPTRequestIdentity {
  readonly installationId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly clientRequestId: string;
  readonly turnId: string;
  readonly windowId: string;
}

export interface ChatGPTHttpRequestFacts {
  readonly 'http.url': string;
  readonly 'http.method': string;
  readonly 'http.headers': HttpHeaders;
  readonly 'http.body': Uint8Array;
}

export const incomingHeaders = (entries: HttpHeaders): Headers => {
  const headers = new Headers();
  for (const [name, value] of entries) {
    if (typeof value !== 'string') throw new TypeError(`Expected a client-supplied ChatGPT header value for ${name}`);
    headers.append(name, value);
  }
  return headers;
};

export const trimHeader = (headers: Headers, name: string): string | null => {
  const value = headers.get(name)?.trim() ?? '';
  return value.length > 0 ? value : null;
};

export const stringField = (record: Record<string, unknown> | null, key: string): string | null => {
  if (record === null) return null;
  const value = record[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
};

export const encodeJsonBody = (body: object): Uint8Array => new TextEncoder().encode(JSON.stringify(body));

const jsonRequest = (
  path: string,
  body: object,
  headers: HttpHeaders,
  accept: string,
  originator = CHATGPT_ORIGINATOR,
): ChatGPTHttpRequestFacts => ({
  'http.url': `${CHATGPT_BACKEND_BASE}${path}`,
  'http.method': 'POST',
  'http.headers': [
    ['originator', originator],
    ['user-agent', CHATGPT_USER_AGENT],
    ['version', CHATGPT_CLI_VERSION],
    ['accept', accept],
    ['content-type', 'application/json'],
    ...headers,
  ],
  'http.body': encodeJsonBody(body),
});

export const codexRequest = (
  path: string,
  accept: string,
  body: object,
  identity: ChatGPTRequestIdentity,
  turnMetadata: string | null,
  responsesLite: boolean,
): ChatGPTHttpRequestFacts => {
  const headers: HttpHeaders = [
    ['session-id', identity.sessionId],
    ['thread-id', identity.threadId],
    ['x-client-request-id', identity.clientRequestId],
    ['x-codex-window-id', identity.windowId],
  ];
  if (turnMetadata !== null) headers.push(['x-codex-turn-metadata', turnMetadata]);
  if (responsesLite) headers.push([CHATGPT_RESPONSES_LITE_HEADER, 'true']);
  return jsonRequest(path, body, headers, accept);
};

export const imageRequest = (path: string, body: object, incoming: Headers): ChatGPTHttpRequestFacts => jsonRequest(
  path,
  body,
  [['x-codex-image-turn-id', trimHeader(incoming, 'x-codex-image-turn-id') ?? uuidV7()]],
  'application/json',
  trimHeader(incoming, 'originator') ?? CHATGPT_ORIGINATOR,
);
