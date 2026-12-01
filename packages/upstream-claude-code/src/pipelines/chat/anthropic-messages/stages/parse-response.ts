import { formatAnthropicError } from '../lib/errors.ts';
import { claudeCodeMessagesFacts } from '../lib/facts.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { parseUpstreamStream, type UpstreamOutcome } from '@floway-dev/upstream';

const MAX_ERROR_BODY_BYTES = 2 * 1024 * 1024;

export const parseResponse = claudeCodeMessagesFacts.defineStage({
  name: 'claude-code.anthropicMessages.parse-response',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: optional<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    if (answer.outcome !== undefined) return { ...answer, outcome: answer.outcome };
    if (answer.http === null) throw new Error('Claude Code requires HTTP response headers or a dial error');
    const parsed = await parseUpstreamStream(answer.http, scope, decodeAnthropicMessagesStream, formatAnthropicError, MAX_ERROR_BODY_BYTES);
    return { ...answer, http: parsed.http, outcome: parsed.outcome };
  },
});
