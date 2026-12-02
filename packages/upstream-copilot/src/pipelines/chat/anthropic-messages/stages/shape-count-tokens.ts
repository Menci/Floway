import { CONTEXT_1M_BETA } from '../../../../model-selection.ts';
import { rawModelFor } from '../../../../models.ts';
import { copilotOperationFacts } from '../../../common/facts.ts';
import {
  deriveAnthropicInitiator,
  hasAnthropicImage,
  normalizeAnthropicBeta,
} from '../lib/headers.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload, UpstreamModel } from '@floway-dev/upstream';

export const shapeAnthropicMessagesCountTokensStage = copilotOperationFacts<'anthropicMessagesCountTokens'>().defineStage({
  name: 'copilot:anthropic-messages-count-tokens:shape',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModel>(),
        payload: required<AnthropicMessagesRequestPayload>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        'copilot.rawModelId': required<string>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const body = facts.payload.body;
    const rawModel = rawModelFor(facts.model, 'anthropicMessages', {
      context1m: facts.payload.anthropicBeta.includes(CONTEXT_1M_BETA),
      reasoningEffort: body.output_config?.effort ?? undefined,
    });

    let headers = setHeader(facts['http.headers'], 'x-initiator', deriveAnthropicInitiator(body.messages));
    if (hasAnthropicImage(body.messages)) {
      headers = setHeader(headers, 'copilot-vision-request', 'true');
    }

    const anthropicBeta = normalizeAnthropicBeta(facts.payload.anthropicBeta, body);
    return await scope.next({
      ...facts,
      'http.headers': headers,
      'copilot.rawModelId': rawModel.id,
      payload: { body, anthropicBeta },
    });
  },
});
