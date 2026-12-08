import { compactionResponse } from '../../../../compaction.ts';
import { copilotOpSpaces } from '../../../space.ts';
import { err, ok, required } from '@floway-dev/pipeline';
import type { OpenAIResponsesResultEx } from '@floway-dev/protocols/openai-responses';
import { textProtocolError } from '@floway-dev/upstream';

const space = copilotOpSpaces.openaiResponsesCompact;

export const reshapeCompactionResponseStage = space.stage.step({
  name: 'copilot:openai-responses-compact:reshape-compaction-response',
  request: {
    needs: { payload: required },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok) return res;
    try {
      return {
        ...res,
        response: ok(compactionResponse(
          req.payload.input,
          res.response.value as unknown as OpenAIResponsesResultEx,
        )),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return {
        ...res,
        response: err(textProtocolError(502, message, 'upstream')),
      };
    }
  },
});
