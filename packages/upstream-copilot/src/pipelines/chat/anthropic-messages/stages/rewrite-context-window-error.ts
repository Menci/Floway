import { copilotOpSpaces } from '../../../dispatch.ts';
import { err, required } from '@floway-dev/pipeline';
import { PROMPT_TOO_LONG_MESSAGE } from '@floway-dev/protocols/anthropic-messages';
import { jsonProtocolError, type ProtocolError } from '@floway-dev/upstream';

const isContextWindowError = (text: string): boolean =>
  text.includes('Request body is too large for model context window') || text.includes('context_length_exceeded');

const errorBodyText = (body: ProtocolError['body']): string | null => {
  switch (body.kind) {
  case 'none':
    return null;
  case 'text':
    return body.text;
  case 'json':
    return JSON.stringify(body.value);
  }
};

const space = copilotOpSpaces.anthropicMessages;

/**
 * Copilot's `/v1/messages` endpoint reports context-window failures with an
 * Anthropic-shape body carrying a Copilot-specific message string; Claude
 * Code's detector matches on the message substring alone (case-insensitive
 * `error.message.toLowerCase().includes('prompt is too long')`), so we
 * rewrite this body to the canonical prompt-too-long envelope and trigger
 * auto-compaction. The envelope + client-bundle evidence live in
 * `@floway-dev/protocols/anthropic-messages` (`PROMPT_TOO_LONG_MESSAGE`). This
 * stage exists in addition to the translate-layer rewriter because Copilot's
 * Anthropic Messages endpoint never traverses the `anthropic-messages-via-*`
 * translation pairs — the Copilot Anthropic Messages substring set here
 * (`Request body is too large...`) is disjoint from the OpenAI Responses/OpenAI
 * Chat Completions shapes those pairs match on.
 */
export const rewriteContextWindowErrorStage = space.stage.step({
  name: 'copilot:anthropic-messages:rewrite-context-window-error',
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res.response.ok || res.response.error.source !== 'upstream') {
      return res;
    }

    const bodyText = errorBodyText(res.response.error.body);
    if (bodyText === null || !isContextWindowError(bodyText)) return res;

    return {
      ...res,
      response: err(jsonProtocolError(
        400,
        {
          type: 'error',
          error: { type: 'invalid_request_error', message: PROMPT_TOO_LONG_MESSAGE },
        },
        'upstream',
      )),
    };
  },
});
