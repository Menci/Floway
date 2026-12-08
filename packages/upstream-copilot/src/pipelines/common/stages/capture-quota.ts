import { detachCopilotQuotaCapture } from '../../../quota.ts';
import { required } from '@floway-dev/pipeline';
import { upstreamBaseSpace } from '@floway-dev/upstream';

export const captureQuotaStage = upstreamBaseSpace.stage.step({
  name: 'copilot:capture-quota',
  request: {
    needs: { upstream: required },
  },
  response: {
    needs: { 'http.head': required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res['http.head'] !== null) {
      detachCopilotQuotaCapture(req.upstream.id, res['http.head'].headers, scope);
    }
    return res;
  },
});
