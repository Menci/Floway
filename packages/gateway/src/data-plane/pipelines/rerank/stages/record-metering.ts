import type { UsageQuantities } from '../../../../repo/types.ts';
import {
  performanceTelemetryForCandidate,
  recordScalarMetering,
  telemetryIdentityForCandidate,
  type UsageEntry,
} from '../../common/index.ts';
import { rerankCoreSpace } from '../space.ts';
import { optional, required } from '@floway-dev/pipeline';
import { parseDecimalString } from '@floway-dev/protocols/common';

export const recordRerankMeteringStage = rerankCoreSpace.stage.step({
  name: 'gateway:rerank:record-metering',
  request: {
    needs: {
      candidate: required,
    },
  },
  response: {
    needs: {
      'http.head': required,
      response: required,
      usageModelKey: optional,
      rerankUsage: optional,
    },
    consumes: ['usageModelKey', 'rerankUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { usageModelKey, rerankUsage, ...rest } = res;

    const entries: UsageEntry[] = [];
    if (rerankUsage !== undefined) {
      const identity = telemetryIdentityForCandidate(req.candidate, usageModelKey);
      const quantities: UsageQuantities = {};
      if (rerankUsage.searchUnits !== undefined) {
        quantities.rerank_searches = parseDecimalString(String(rerankUsage.searchUnits));
      }
      if (rerankUsage.totalTokens !== undefined) {
        quantities.input_tokens = parseDecimalString(String(rerankUsage.totalTokens));
      }
      const pricingFacts = rerankUsage.totalTokens === undefined ? {} : { inputTokens: rerankUsage.totalTokens };
      entries.push({
        identity,
        quantities,
        pricingFacts,
        dumpTokenUsage: null,
      });
    }

    recordScalarMetering(scope, {
      telemetry: performanceTelemetryForCandidate(req.candidate, 'rerank', scope.services),
      response: res.response,
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});
