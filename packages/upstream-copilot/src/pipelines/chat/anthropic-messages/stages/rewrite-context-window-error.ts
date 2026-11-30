import { copilotFactsFor } from '../../../common/facts.ts';
import { formatAnthropicMessagesError } from '../../../common/lib/format-errors.ts';
import { setHeader, type HttpResponseFact } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const space = copilotFactsFor<'anthropicMessages'>();

// Claude Code's detector recognizes this exact message and starts auto-compaction.
// https://github.com/caozhiyuan/copilot-api/blob/88840ed80000635902b90a35989b1e795d289fdf/src/services/copilot/create-messages.ts
export const rewriteContextWindowError = space.defineStage({
  name: 'copilot.anthropicMessages.rewriteContextWindowError',
  through: {
    request: { needs: {}, provides: {}, consumes: [] },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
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
    if (http === null || outcome.kind !== 'error' || outcome.source !== 'upstream') return back;

    const error = JSON.stringify(outcome.error);
    if (!error.includes('Request body is too large for model context window') && !error.includes('context_length_exceeded')) {
      return back;
    }
    const headers = setHeader(http.headers, 'content-type', 'application/json');
    return {
      ...back,
      http: { ...http, status: 400, statusText: 'Bad Request', headers },
      outcome: { ...outcome, error: formatAnthropicMessagesError(400, PROMPT_TOO_LONG_MESSAGE) },
    };
  },
});
