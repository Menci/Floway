import { rawModelFor } from '../../../../models.ts';
import { copilotOperationFacts } from '../../../common/facts.ts';
import { attachCacheControlMarkers, deriveChatInitiator, hasChatImage } from '../lib/shape.ts';
import { setHeader, type HttpHeaders } from '@floway-dev/http';
import { required } from '@floway-dev/pipeline';
import type { OpenAIChatCompletionsPayloadEx } from '@floway-dev/protocols/openai-chat-completions';
import type { UpstreamModel } from '@floway-dev/upstream';

export const shapeOpenAIChatCompletionsStage = copilotOperationFacts<'openaiChatCompletions'>().defineStage({
  name: 'copilot:openai-chat-completions:shape',
  through: {
    request: {
      needs: {
        'http.headers': required<HttpHeaders>(),
        model: required<UpstreamModel>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
      },
      provides: {
        'http.headers': required<HttpHeaders>(),
        payload: required<OpenAIChatCompletionsPayloadEx>(),
        'copilot.rawModelId': required<string>(),
      },
    },
  },
  execute: async (facts, scope) => {
    // No accelerated-lane hint here on purpose: Copilot's /chat/completions
    // ignores `service_tier` and echoes `service_tier: "default"`, which would
    // hide fast-tier billing from downstream metering.
    const reasoningEffort = facts.payload.reasoning_effort && facts.payload.reasoning_effort !== 'none'
      ? facts.payload.reasoning_effort
      : undefined;
    const rawModel = rawModelFor(facts.model, 'openaiChatCompletions', { reasoningEffort });

    const payload = attachCacheControlMarkers(facts.payload);
    let headers = setHeader(facts['http.headers'], 'x-initiator', deriveChatInitiator(payload.messages));
    if (hasChatImage(payload.messages)) {
      headers = setHeader(headers, 'copilot-vision-request', 'true');
    }

    return await scope.next({
      ...facts,
      'http.headers': headers,
      'copilot.rawModelId': rawModel.id,
      payload,
    });
  },
});
