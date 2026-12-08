import { mapKimiCodeStreamEvents } from '../../../../speed.ts';
import { kimiCodeOpSpaces } from '../../../space.ts';
import { ok, required } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';

// Expose the catalog lane selected by Floway on Responses events when Kimi omits
// its response `service_tier` marker.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://developers.openai.com/api/docs/guides/priority-processing
export const stampKimiCodeResponsesServiceTierStage = kimiCodeOpSpaces.openaiResponses.stage.step({
  name: 'kimi-code:openai-responses:stamp-service-tier',
  request: {
    needs: { 'kimi.lane': required, payload: required },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (!res.response.ok || !isFastServiceTier(req.payload.service_tier)) return res;
    const tier = req['kimi.lane'] === 'fast' ? FAST_SERVICE_TIER : 'default';
    return {
      ...res,
      response: ok(mapKimiCodeStreamEvents(
        scope,
        res.response.value,
        event => ('response' in event ? { ...event, response: { ...event.response, service_tier: tier } } : event),
      )),
    };
  },
});
