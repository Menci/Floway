import { applyAnthropicClaudeCodeIdentityHeaders } from '../lib/headers.ts';
import {
  defineStep,
  required,
  type HttpHeaders,
} from '@floway-dev/pipeline';
import type { AnthropicMessagesPayload } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

// Applies Claude Code SDK session correlation (`x-interaction-id`) and proxy
// wire identity headers after base authentication succeeds.
export const copilotAnthropicMessagesApplyIdentityStage = defineStep({
  name: 'copilot:anthropic-messages:apply-identity',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayload<TextValue>>(),
      'outbound.http.headers': required<HttpHeaders>(),
    },
    provides: {
      'outbound.http.headers': required<HttpHeaders>(),
    },
  },
  execute: async (req, scope) => {
    const headers = await applyAnthropicClaudeCodeIdentityHeaders(
      req['outbound.http.headers'],
      req.model.upstreamModelId,
      req.payload.metadata?.user_id ?? undefined,
    );
    return await scope.next({
      ...req,
      'outbound.http.headers': headers,
    });
  },
});
