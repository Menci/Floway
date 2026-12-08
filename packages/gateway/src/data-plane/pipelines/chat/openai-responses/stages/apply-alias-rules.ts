import { gatewayCoreSpaces } from '../../../common/space.ts';
import { applyRulesToOpenAIResponses } from '../../common/alias-rules.ts';
import { required } from '@floway-dev/pipeline';
import type { CanonicalOpenAIResponsesPayload } from '@floway-dev/protocols/openai-responses';

export const applyAliasRulesStage = gatewayCoreSpaces.openaiResponses.stage.step({
  name: 'gateway:openai-responses:apply-alias-rules',
  request: {
    needs: {
      candidate: required,
      payload: required,
    },
    provides: {
      payload: required,
    },
  },
  execute: async (req, scope) => {
    if (req.candidate.rules === undefined) return await scope.next(req);
    const updated = applyRulesToOpenAIResponses(req.payload, req.candidate.rules) as CanonicalOpenAIResponsesPayload;
    return await scope.next(updated === req.payload ? req : { ...req, payload: updated });
  },
});
