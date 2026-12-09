import {
  performanceTelemetry,
  recordScalarMetering,
  requestOnlyUsageEntry,
  telemetryIdentity,
  usageEntryFromTokenUsage,
  type UsageEntry,
} from '../../common/index.ts';
import { decisionCoreSpace } from '../space.ts';
import { optional, required } from '@floway-dev/pipeline';

// Floway bills decision models on disjoint input and prompt-caching tokens;
// responses without usage still settle a request-only usage entry alongside
// performance telemetry.
export const recordDecisionMeteringStage = decisionCoreSpace.stage.step({
  name: 'gateway:decision:record-metering',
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
      decisionUsage: optional,
    },
    consumes: ['model', 'decisionUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { model: resModel, decisionUsage, ...rest } = res;
    const effectiveModel = resModel ?? req.model;

    const entries: UsageEntry[] = [];
    if (decisionUsage !== undefined) {
      const identity = telemetryIdentity(req.upstream, effectiveModel);
      entries.push(
        decisionUsage.tokens === null
          ? requestOnlyUsageEntry(identity)
          : usageEntryFromTokenUsage(identity, decisionUsage.tokens),
      );
    }

    recordScalarMetering(scope, {
      telemetry: performanceTelemetry(req.upstream, req.model, 'decision', scope.services),
      response: res.response,
      dialStartedAt: res['outbound.http.dialStartedAt'],
      entries,
      finishedAt: performance.now(),
    });
    return rest;
  },
});
