import { mapKimiCodeStreamEvents } from '../../../../speed.ts';
import { ok, required } from '@floway-dev/pipeline';
import { upstreamOpSpaces } from '@floway-dev/upstream';

// Messages accepted fast without a usage speed marker. Stamp the selected speed
// onto `message_start` usage when Kimi omits it.
// https://www.kimi.com/code/docs/en/kimi-code/models.html
// https://platform.claude.com/docs/en/build-with-claude/fast-mode
export const stampKimiCodeMessagesSpeedStage = upstreamOpSpaces.anthropicMessages.stage.step({
  name: 'kimi-code:anthropic-messages:stamp-speed',
  request: {
    needs: { payload: required },
  },
  response: {
    needs: { response: required },
    provides: { response: required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const speed = req.payload.body.speed;
    if (!res.response.ok || (speed !== 'fast' && speed !== 'standard')) return res;
    return {
      ...res,
      response: ok(mapKimiCodeStreamEvents(
        scope,
        res.response.value,
        event => (event.type === 'message_start'
          ? { ...event, message: { ...event.message, usage: { ...event.message.usage, speed } } }
          : event),
      )),
    };
  },
});
