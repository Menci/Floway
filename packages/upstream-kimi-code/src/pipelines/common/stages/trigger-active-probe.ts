import { detachKimiCodeProbes } from '../../../probe.ts';
import { kimiCodeBaseSpace } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const triggerKimiCodeActiveProbeStage = kimiCodeBaseSpace.stage.step({
  name: 'kimi-code:trigger-active-probe',
  request: {
    needs: {
      upstream: required,
      'kimi.config': required,
    },
  },
  response: {
    needs: { 'http.head': required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res['http.head'] !== null) {
      // Quota exhaustion (429) and plan restrictions (403) warrant a current read.
      // https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
      const forceUsage = res['http.head'].status === 429 || res['http.head'].status === 403;
      detachKimiCodeProbes(req.upstream, req['kimi.config'], scope, forceUsage);
    }
    return res;
  },
});
