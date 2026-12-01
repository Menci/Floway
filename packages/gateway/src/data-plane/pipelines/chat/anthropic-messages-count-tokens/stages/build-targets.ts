import type { CandidateEntry } from '../../../common/facts.ts';
import { buildAnthropicCountTokensAffinityTargets } from '../lib/affinity.ts';
import { anthropicMessagesCountTokensSpace, type AnthropicCountTokensAttemptTarget } from '../lib/facts.ts';
import { required } from '@floway-dev/pipeline';
import type { AnthropicMessagesCountTokensPayload } from '@floway-dev/protocols/anthropic-messages';

const { defineStage } = anthropicMessagesCountTokensSpace;

export const buildAnthropicMessagesCountTokensTargets = defineStage({
  name: 'anthropicMessagesCountTokens.build-targets',
  through: {
    request: {
      needs: {
        requestedModel: required<string>(),
        candidates: required<readonly CandidateEntry[]>(),
        payload: required<AnthropicMessagesCountTokensPayload>(),
      },
      provides: {
        attemptTargets: required<readonly AnthropicCountTokensAttemptTarget[]>(),
      },
      consumes: ['requestedModel', 'candidates', 'payload'],
    },
    response: { needs: {}, provides: {}, consumes: [] },
  },
  async execute(facts, scope) {
    const { requestedModel: _requestedModel, candidates, payload, ...rest } = facts;
    const attemptTargets = await buildAnthropicCountTokensAffinityTargets(
      payload,
      candidates,
      scope.services.affinity,
    );
    return await scope.next({ ...rest, attemptTargets });
  },
});
