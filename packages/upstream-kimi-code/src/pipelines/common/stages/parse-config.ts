import { parseKimiCodeUpstreamConfig } from '../../../config.ts';
import { kimiCodeBaseSpace } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const parseKimiCodeConfigStage = kimiCodeBaseSpace.stage.step({
  name: 'kimi-code:parse-config',
  request: {
    needs: { upstream: required },
    provides: { 'kimi.config': required },
  },
  execute: async (req, scope) => {
    if (req.upstream.kind !== 'kimi-code') {
      throw new TypeError(`Expected kimi-code upstream snapshot, got ${req.upstream.kind}`);
    }
    return await scope.next({
      ...req,
      'kimi.config': parseKimiCodeUpstreamConfig(req.upstream.config),
    });
  },
});
