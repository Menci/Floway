import { isClaudeCodeShapedRequest } from '../../../../detection.ts';
import { pickClaudeCodeHeaders } from '../../../../headers.ts';
import type { ClaudeCodeUpstreamData } from '../../../../models.ts';
import { applyClaudeCodeMimicry } from '../lib/mimicry.ts';
import {
  hasHeader,
  headersToPlainEntries,
  optional,
  required,
  setHeader,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import {
  defineUpstreamOpFacts,
  encodeJsonBody,
  headersForAnthropicMessagesCall,
  UPSTREAM_PIPELINE_ENTRY,
} from '@floway-dev/upstream';

export const ANTHROPIC_MESSAGES_ENDPOINT = 'https://api.anthropic.com/v1/messages?beta=true';

const space = defineUpstreamOpFacts<'anthropicMessages'>();

// Detects whether an inbound request already carries a real Claude Code
// fingerprint: shaped traffic preserves caller system blocks and allowlisted
// headers verbatim, while unshaped traffic runs the re-mimicry transforms and
// pins the full Claude Code header surface. Prepared above `auth-retry` so a
// 401 retry reuses the exact wire bytes and headers.
export const claudeCodePrepareStage = space.defineStage({
  name: 'claude-code:anthropicMessages:prepare',
  through: {
    request: {
      needs: UPSTREAM_PIPELINE_ENTRY,
      provides: {
        'http.url': required,
        'http.method': required,
        'http.headers': required,
        'http.body': required,
      },
    },
    response: {
      needs: {
        http: required,
        outcome: required,
      },
      provides: {
        usageModelKey: optional,
      },
    },
  },
  execute: async (facts, scope) => {
    const upstreamModelId = (facts.model.upstreamData as ClaudeCodeUpstreamData).upstreamModelId;
    const baseBody: AnthropicMessagesPayload = { ...facts.payload.body, model: facts.model.id };

    const passthroughLines = headersForAnthropicMessagesCall(
      headersToPlainEntries(facts['http.headers']),
      facts.payload.anthropicBeta,
    );
    const looksShaped = isClaudeCodeShapedRequest({
      headers: new Headers(passthroughLines.map(([name, value]): [string, string] => [name, value])),
      body: baseBody,
    });

    const shapedBody = looksShaped
      ? baseBody
      : applyClaudeCodeMimicry(baseBody, facts.model, facts.upstream.id);

    let outboundHeaders: HttpHeaders;
    if (looksShaped) {
      outboundHeaders = passthroughLines.map(([name, value]): [string, string] => [name, value]);
      // Sub2api always sets Content-Type when the inbound omits it so the
      // upstream never receives a body-bearing request without a media type.
      if (!hasHeader(outboundHeaders, 'content-type')) {
        outboundHeaders = setHeader(outboundHeaders, 'content-type', 'application/json');
      }
    } else {
      outboundHeaders = Object.entries(pickClaudeCodeHeaders(upstreamModelId));
    }

    // Force `stream: true` regardless of caller intent: Floway's Anthropic
    // Messages egress always consumes SSE streams from Claude Code.
    const wireBody: AnthropicMessagesPayload = {
      ...shapedBody,
      model: upstreamModelId,
      stream: true,
    };

    const answer = await scope.next({
      ...facts,
      'http.url': ANTHROPIC_MESSAGES_ENDPOINT,
      'http.method': 'POST',
      'http.headers': outboundHeaders,
      'http.body': encodeJsonBody(wireBody),
    });

    const emitUsageModelKey = upstreamModelId !== facts.model.upstreamModelId && answer.outcome.kind !== 'error';
    return {
      ...answer,
      ...(emitUsageModelKey ? { usageModelKey: upstreamModelId } : {}),
    };
  },
});
