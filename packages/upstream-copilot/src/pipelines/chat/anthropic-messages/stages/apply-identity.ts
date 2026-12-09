import { applyAnthropicClaudeCodeIdentityHeaders } from '../lib/headers.ts';
import {
  required,
  type Step,
} from '@floway-dev/pipeline';
import {
  upstreamOpSpaces,
  type UpstreamRequest,
  type UpstreamResponse,
  type UpstreamServices,
} from '@floway-dev/upstream';

// Applies Claude Code SDK session correlation (`x-interaction-id`) and proxy
// wire identity headers after base authentication succeeds.
export const copilotAnthropicMessagesApplyIdentityStage: Step<
  UpstreamRequest<'anthropicMessages'>,
  UpstreamResponse<'anthropicMessages'>,
  UpstreamServices
> = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'copilot:anthropic-messages:apply-identity',
  request: {
    needs: {
      model: required,
      payload: required,
      'outbound.http.headers': required,
    },
    provides: {
      'outbound.http.headers': required,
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
