import type { GatewayServices, UpstreamTranslationMeta } from '../space.ts';
import {
  defineStep,
  optional,
  service,
} from '@floway-dev/pipeline';

// Sits above `runFailoverStage` so only the winning attempt's translation
// metadata and pre-translation error envelope are stamped onto the request dump.
export const applyTranslationDumpStage = defineStep({
  name: 'gateway:apply-translation-dump',
  services: service<GatewayServices>(),
  response: {
    needs: {
      upstreamTranslation: optional<UpstreamTranslationMeta>(),
    },
    consumes: ['upstreamTranslation'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { upstreamTranslation, ...rest } = res;
    if (upstreamTranslation !== undefined) {
      const dump = scope.services.dump;
      dump?.setUpstreamTargetApi(upstreamTranslation.targetApi);
      if (upstreamTranslation.errorEnvelope !== undefined) {
        dump?.upstreamApiError(upstreamTranslation.errorEnvelope);
      }
    }
    return rest;
  },
});
