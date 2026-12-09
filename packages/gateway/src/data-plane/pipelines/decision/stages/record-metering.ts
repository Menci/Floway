import {
  performanceTelemetry,
  recordScalarMetering,
  requestOnlyUsageEntry,
  telemetryIdentity,
  usageEntryFromTokenUsage,
  type GatewayServices,
  type UsageEntry,
} from '../../common/index.ts';
import type { DecisionMeasuredUsage } from '../space.ts';
import {
  defineStep,
  optional,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Floway bills decision models on disjoint input and prompt-caching tokens;
// responses without usage still settle a request-only usage entry alongside
// performance telemetry.
export const recordDecisionMeteringStage = defineStep({
  name: 'gateway:decision:record-metering',
  services: service<GatewayServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'decision'>, UpstreamOperationError<'decision'>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      'outbound.http.dialStartedAt': optional<number>(),
      decisionUsage: optional<DecisionMeasuredUsage>(),
    },
    consumes: ['decisionUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { decisionUsage, ...rest } = res;

    const entries: UsageEntry[] = [];
    if (decisionUsage !== undefined) {
      const identity = telemetryIdentity(req.upstream, req.model);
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
