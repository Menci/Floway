import { parseKimiCodeUpstreamConfig, type KimiCodeUpstreamConfig } from '../../../config.ts';
import { detachKimiCodeProbes } from '../../../probe.ts';
import { required } from '@floway-dev/pipeline';
import { upstreamBaseSpace, type UpstreamSnapshot } from '@floway-dev/upstream';

const parseSnapshotConfig = (upstream: UpstreamSnapshot): KimiCodeUpstreamConfig => {
  if (upstream.kind !== 'kimi-code') {
    throw new TypeError(`Expected kimi-code upstream snapshot, got ${upstream.kind}`);
  }
  return parseKimiCodeUpstreamConfig(upstream.config);
};

export const triggerKimiCodeActiveProbeStage = upstreamBaseSpace.stage.step({
  name: 'kimi-code:trigger-active-probe',
  request: {
    needs: { upstream: required },
  },
  response: {
    needs: { 'http.head': required },
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    if (res['http.head'] !== null) {
      const config = parseSnapshotConfig(req.upstream);
      // Quota exhaustion (429) and plan restrictions (403) warrant a current read.
      // https://www.kimi.com/code/docs/en/kimi-code/error-reference.html
      const forceUsage = res['http.head'].status === 429 || res['http.head'].status === 403;
      detachKimiCodeProbes(req.upstream, config, scope, forceUsage);
    }
    return res;
  },
});
