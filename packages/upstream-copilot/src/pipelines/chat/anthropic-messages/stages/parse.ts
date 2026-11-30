import { copilotFactsFor } from '../../../common/facts.ts';
import { formatAnthropicMessagesError } from '../../../common/lib/format-errors.ts';
import { ERROR_BODY_BYTES } from '../../../common/lib/wire-request.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required } from '@floway-dev/pipeline';
import { decodeAnthropicMessagesStream } from '@floway-dev/protocols/anthropic-messages';
import { parseUpstreamStream, type UpstreamOutcome } from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessages'>();

export const parse = space.defineStage({
  name: 'copilot.anthropicMessages.parse',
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
    const back = await scope.next(facts);
    const { http, outcome } = back;
    if (outcome !== undefined) return { ...back, outcome };
    if (http === null) throw new Error('Copilot anthropicMessages has neither an HTTP response nor an outcome');
    const parsed = await parseUpstreamStream(http, scope, decodeAnthropicMessagesStream, formatAnthropicMessagesError, ERROR_BODY_BYTES);
    return { ...back, http: parsed.http, outcome: parsed.outcome };
  },
});
