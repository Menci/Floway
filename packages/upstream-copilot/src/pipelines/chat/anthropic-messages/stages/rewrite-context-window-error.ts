import { copilotOperationFacts } from '../../../common/facts.ts';
import { required } from '@floway-dev/pipeline';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const isContextWindowError = (text: string): boolean =>
  text.includes('Request body is too large for model context window')
  || text.includes('context_length_exceeded');

/**
 * Copilot's `/v1/messages` endpoint reports context-window failures with a
 * Copilot-specific message string; Claude Code's auto-compaction detector
 * matches case-insensitively on `prompt is too long`, so rewrite matching
 * upstream errors into Anthropic's canonical 400 invalid_request_error envelope.
 */
export const rewriteContextWindowErrorStage = copilotOperationFacts<'anthropicMessages'>().defineStage({
  name: 'copilot:anthropic-messages:rewrite-context-window-error',
  through: {
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'anthropicMessages'>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    if (back.outcome.kind !== 'error' || back.outcome.error.source !== 'upstream') return back;

    const bodyText = typeof back.outcome.error.body === 'string'
      ? back.outcome.error.body
      : JSON.stringify(back.outcome.error.body);
    if (!isContextWindowError(bodyText)) return back;

    return {
      ...back,
      outcome: {
        kind: 'error',
        error: {
          body: {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: PROMPT_TOO_LONG_MESSAGE,
            },
          },
          source: 'upstream',
          status: 400,
          headers: [['content-type', 'application/json']],
        },
      },
    };
  },
});
