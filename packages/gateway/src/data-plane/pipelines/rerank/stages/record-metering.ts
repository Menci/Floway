import type { UsageQuantities } from '../../../../repo/types.ts';
import {
  performanceTelemetry,
  recordScalarMetering,
  telemetryIdentity,
  type UsageEntry,
} from '../../common/index.ts';
import { rerankCoreSpace } from '../space.ts';
import { optional, required } from '@floway-dev/pipeline';
import { parseDecimalString } from '@floway-dev/protocols/common';

export const recordRerankMeteringStage = rerankCoreSpace.stage.step({
  name: 'gateway:rerank:record-metering',
  request: {
    needs: {
      upstream: required,
      model: required,
    },
  },
  response: {
    needs: {
      response: required,
      'http.dialStartedAt': optional,
      rerankUsage: optional,
    },
    consumes: ['http.dialStartedAt', 'rerankUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { 'http.dialStartedAt': _dialStartedAt, rerankUsage, ...rest } = res;

    const entries: UsageEntry[] = [];
    if (rerankUsage !== undefined) {
      const usageModelKey = rerankUsage.usageModelKey
        ?? (res.response.ok ? res.response.value.usageModelKey : undefined);
      const identity = telemetryIdentity(req.upstream, req.model, usageModelKey);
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
      telemetry: performanceTelemetry(req.upstream, req.model, 'rerank', scope.services),
      response: res.response,
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});
