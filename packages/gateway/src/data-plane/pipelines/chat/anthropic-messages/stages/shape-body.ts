import { shapeAnthropicMessagesSharedPayload } from '../lib/shape.ts';
import { defineStep, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { UpstreamModel } from '@floway-dev/upstream';

export const shapeAnthropicMessagesBodyStage = defineStep({
  name: 'gateway:anthropic-messages:shape-body',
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
    const shaped = shapeAnthropicMessagesSharedPayload(
      req.payload,
      req.anthropicBeta,
      req.model.enabledFlags,
    );
    if (shaped.payload === req.payload && shaped.anthropicBeta === req.anthropicBeta) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: shaped.payload,
      anthropicBeta: shaped.anthropicBeta,
    });
  },
});
