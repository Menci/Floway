import { gatewayCoreSpaces } from '../../../../common/index.ts';
import { applyRulesToGeminiGenerateContent } from '../../../common/index.ts';
import { required } from '@floway-dev/pipeline';

export const applyAnthropicMessagesCountTokensGeminiRulesStage = gatewayCoreSpaces.geminiGenerateContentCountTokens.stage.step({
  name: 'gateway:anthropic-messages-count-tokens:apply-gemini-rules',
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
    const payload = applyRulesToGeminiGenerateContent(req.payload, req.candidate.rules);
    return await scope.next(payload === req.payload ? req : { ...req, payload });
  },
});
