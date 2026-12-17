import { isClaudeCodeShapedRequest } from '../../detection.ts';
import { pickClaudeCodeHeaders } from '../../headers.ts';
import { applyClaudeCodeMimicry } from '../lib/mimicry.ts';
import type { TextValue } from '@floway-dev/json-shared';
import {
  defineStep,
  hasHeader,
  headersToPlainEntries,
  optional,
  required,
  service,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { HttpRequestBody } from '@floway-dev/protocols/common';
import {
  PROTOCOL_OPS,
  type UpstreamModel,
  type UpstreamServices,
  type UpstreamSnapshot,
} from '@floway-dev/upstream';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages?beta=true';

// Projects filtered inbound headers and Anthropic beta flags into either a
// genuine Claude Code passthrough request or a re-mimicked wire payload,
// unconditionally forcing `stream: true` for SSE egress.
export const claudeCodeAnthropicMessagesBuildHttpRequestStage = defineStep({
  name: `claude-code:${PROTOCOL_OPS.anthropicMessages.slug}:build-http-request`,
  services: service<UpstreamServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
      'outbound.http.headers': optional<HttpHeaders>(),
    },
    provides: {
      'outbound.http.url': required<string>(),
      'outbound.http.method': required<string>(),
      'outbound.http.headers': required<HttpHeaders>(),
      'outbound.http.body': required<HttpRequestBody>(),
    },
  },
  execute: async (req, scope) => {
    const upstreamModelId = req.model.upstreamModelId;
    const headers = req['outbound.http.headers'] ?? [];
    const looksShaped = isClaudeCodeShapedRequest({
      headers: new Headers(headersToPlainEntries(headers)),
      body: req.payload,
      upstreamModelId,
    });

    const shapedBody = looksShaped
      ? req.payload
      : await applyClaudeCodeMimicry(req.payload, req.model, req.upstream.id, scope.services.fileStore);

    const wireHeaders: HttpHeaders = looksShaped
      ? (hasHeader(headers, 'content-type')
          ? headers
          : setHeader(headers, 'content-type', 'application/json'))
      : Object.entries(pickClaudeCodeHeaders(upstreamModelId));

    return await scope.next({
      ...req,
      'outbound.http.url': ANTHROPIC_MESSAGES_ENDPOINT,
      'outbound.http.method': 'POST',
      'outbound.http.headers': wireHeaders,
      'outbound.http.body': {
        kind: 'json',
        value: {
          ...shapedBody,
          model: upstreamModelId,
          stream: true,
        },
      },
    });
  },
});
