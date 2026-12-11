import { stripBillingAttributionFromPayload } from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel } from '@floway-dev/upstream';

export const stripAnthropicMessagesBillingAttributionStage = defineStep({
  name: 'gateway:anthropic-messages:strip-billing-attribution',
  request: {
    needs: {
      model: required<UpstreamModel>(),
      payload: required<AnthropicMessagesPayloadEx>(),
      anthropicBeta: required<readonly string[]>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx>(),
      anthropicBeta: required<readonly string[]>(),
    },
  },
  execute: async (req, scope) => {
    const stripped = stripBillingAttributionFromPayload(
      req.payload,
      req.anthropicBeta,
      req.model.enabledFlags,
    );
    if (stripped.payload === req.payload && stripped.anthropicBeta === req.anthropicBeta) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: stripped.payload,
      anthropicBeta: stripped.anthropicBeta,
    });
  },
});
