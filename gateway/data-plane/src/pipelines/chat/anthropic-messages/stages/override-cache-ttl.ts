import type { GatewayServices } from '../../../common/index.ts';
import { overrideAnthropicMessagesCacheTtl } from '../lib/cache-ttl.ts';
import { defineStep, required, service } from '@floway-dev/pipeline';
import type { AnthropicMessagesPayloadEx } from '@floway-dev/protocols/anthropic-messages';
import type { TextValue } from '@floway-dev/protocols/common';

export const overrideAnthropicMessagesCacheTtlStage = defineStep({
  name: 'gateway:anthropic-messages:override-cache-ttl',
  services: service<GatewayServices>(),
  request: {
    needs: {
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
      anthropicBeta: required<readonly string[]>(),
    },
    provides: {
      payload: required<AnthropicMessagesPayloadEx<TextValue>>(),
      anthropicBeta: required<readonly string[]>(),
    },
  },
  execute: async (req, scope) => {
    const ttl = scope.services.auth.clientSettings.anthropicMessagesCacheTtl.value;
    const rewritten = overrideAnthropicMessagesCacheTtl(req.payload, req.anthropicBeta, ttl);
    if (rewritten.payload === req.payload && rewritten.anthropicBeta === req.anthropicBeta) {
      return await scope.next(req);
    }
    return await scope.next({
      ...req,
      payload: rewritten.payload,
      anthropicBeta: rewritten.anthropicBeta,
    });
  },
});
