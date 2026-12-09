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
      'outbound.http.head': required,
      'outbound.http.dialStartedAt': optional,
      model: optional,
      rerankUsage: optional,
    },
    consumes: ['model', 'rerankUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { model: resModel, rerankUsage, ...rest } = res;
    const effectiveModel = resModel ?? req.model;

    const entries: UsageEntry[] = [];
    if (rerankUsage !== undefined) {
      const identity = telemetryIdentity(req.upstream, effectiveModel);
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
      dialStartedAt: res['outbound.http.dialStartedAt'],
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});
