import { isClaudeCodeShapedRequest } from '../../../../detection.ts';
import { pickClaudeCodeHeaders } from '../../../../headers.ts';
import { applyClaudeCodeMimicry } from '../lib/mimicry.ts';
import {
  hasHeader,
  headersToPlainEntries,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import { createBuildHttpRequestStage, PROTOCOL_OPS } from '@floway-dev/upstream';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages?beta=true';

// Projects filtered inbound headers and Anthropic beta flags into either a
// genuine Claude Code passthrough request or a re-mimicked wire payload,
// unconditionally forcing `stream: true` for SSE egress.
export const claudeCodeAnthropicMessagesBuildHttpRequestStage = createBuildHttpRequestStage('anthropicMessages', {
  name: `claude-code:${PROTOCOL_OPS.anthropicMessages.slug}:build-http-request`,
  build: ({ upstream, model, payload, headers }) => {
    const upstreamModelId = model.upstreamModelId;
    const looksShaped = isClaudeCodeShapedRequest({
      headers: new Headers(headersToPlainEntries(headers)),
      body: payload,
      upstreamModelId,
    });

    const shapedBody = looksShaped
      ? payload
      : applyClaudeCodeMimicry(payload, model, upstream.id);

    const wireHeaders: HttpHeaders = looksShaped
      ? (hasHeader(headers, 'content-type')
          ? headers
          : setHeader(headers, 'content-type', 'application/json'))
      : Object.entries(pickClaudeCodeHeaders(upstreamModelId));

    return {
      url: ANTHROPIC_MESSAGES_ENDPOINT,
      method: 'POST',
      headers: wireHeaders,
      body: {
        kind: 'json',
        value: {
          ...shapedBody,
          model: upstreamModelId,
          stream: true,
        },
      },
    };
  },
});
