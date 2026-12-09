import { parseCustomUpstreamConfig } from '../../../config.ts';
import { customBaseSpace } from '../../space.ts';
import { required } from '@floway-dev/pipeline';

export const parseCustomConfigStage = customBaseSpace.stage.step({
  name: 'custom:parse-config',
  request: {
    needs: { upstream: required },
    provides: { 'custom.config': required },
  },
  execute: async (req, scope) => {
    if (req.upstream.kind !== 'custom') {
      throw new Error(`Expected custom upstream record, got ${req.upstream.kind}`);
    }
    return await scope.next({
      ...req,
      'custom.config': parseCustomUpstreamConfig(req.upstream.config),
    });
  },
});
