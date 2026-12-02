import type { ModelCandidate } from '../../../../models/resolution.ts';
import type { ChatTargetApi } from '../../../common/facts.ts';
import { chatOperationFacts } from '../../common/facts.ts';
import { anthropicMessagesGenerateTarget } from '../lib/request-shaping.ts';
import { optional, required } from '@floway-dev/pipeline';
import type { AnthropicMessagesRequestPayload } from '@floway-dev/upstream';

export const prepareAnthropicMessagesTargetStage = chatOperationFacts<'anthropicMessages'>().defineStage({
  name: 'anthropic-messages:prepare-target',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<AnthropicMessagesRequestPayload>(),
        targetApi: optional<ChatTargetApi>(),
      },
      provides: {
        payload: required<AnthropicMessagesRequestPayload>(),
        targetApi: required<ChatTargetApi>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const targetApi = facts.targetApi ?? anthropicMessagesGenerateTarget.pick(facts.candidate.model.endpoints);
    return await scope.next({
      ...facts,
      payload: {
        ...facts.payload,
        body: {
          ...facts.payload.body,
          model: facts.candidate.model.id,
          stream: true,
        },
      },
      targetApi,
    });
  },
});
