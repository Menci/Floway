import { pickClaudeCodeHeaders } from '../../../../headers.ts';
import { formatAnthropicError } from '../lib/errors.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import { hasHeader, setHeader, type HttpHeaders, type HttpResponseFact, type HttpStreamError } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import { httpDialError, type UpstreamModelSnapshot, type UpstreamOutcome } from '@floway-dev/upstream';

// https://github.com/anthropics/anthropic-sdk-typescript/blob/3b45cd3b69c956ac63384fdb09ce1d8109f3fa80/src/resources/beta/messages/messages.ts
const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages?beta=true';
const encoder = new TextEncoder();

interface DialRequestInput {
  readonly 'http.headers': HttpHeaders;
  readonly payload: AnthropicMessagesPayload;
  readonly model: UpstreamModelSnapshot;
  readonly 'claudeCode.shaped': boolean;
}

const prepareDialRequest = (facts: DialRequestInput) => {
  const { payload, 'claudeCode.shaped': shaped, 'http.headers': inboundHeaders, ...request } = facts;
  const wireHeaders: HttpHeaders = shaped
    ? inboundHeaders
    : Object.entries(pickClaudeCodeHeaders(request.model.upstreamModelId));
  // Ensure body-bearing requests carry a media type when shaped callers omit it.
  // https://github.com/Wei-Shaw/sub2api/blob/4a5665da5b2c6b83c4597844ea6e573746c821b1/backend/internal/service/gateway_service.go#L421-L444
  const headers = hasHeader(wireHeaders, 'content-type')
    ? wireHeaders
    : setHeader(wireHeaders, 'content-type', 'application/json');
  const body = encoder.encode(JSON.stringify({
    ...payload,
    model: request.model.upstreamModelId,
    stream: true,
  }));
  return {
    ...request,
    'http.url': ANTHROPIC_MESSAGES_ENDPOINT,
    'http.method': 'POST',
    'http.headers': headers,
    'http.body': body,
  };
};

export const dial = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.dial',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        payload: required<AnthropicMessagesPayload>(),
        model: required<UpstreamModelSnapshot>(),
        'claudeCode.shaped': required<boolean>(),
      },
      provides: {
        'http.url': required<string>(),
        'http.method': required<string>(),
        'http.headers': required<HttpHeaders>(),
        'http.body': required<Uint8Array | null>(),
      },
      consumes: ['payload', 'claudeCode.shaped'],
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        'http.error': optional<HttpStreamError>(),
      },
      provides: {
        outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
      },
      consumes: ['http.error'],
    },
  },
  async execute(facts, scope) {
    const prepared = prepareDialRequest(facts);
    const { 'http.error': failure, ...answer } = await scope.next(prepared);
    return failure === undefined
      ? answer
      : { ...answer, outcome: httpDialError(failure, formatAnthropicError) };
  },
});
