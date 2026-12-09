import type { UsageQuantities } from '../../../../repo/types.ts';
import {
  performanceTelemetry,
  recordScalarMetering,
  telemetryIdentity,
  type GatewayServices,
  type UsageEntry,
} from '../../common/index.ts';
import type { RerankUsage } from '../space.ts';
import {
  defineStep,
  optional,
  required,
  service,
  type Result,
} from '@floway-dev/pipeline';
import { parseDecimalString } from '@floway-dev/protocols/common';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

export const recordRerankMeteringStage = defineStep({
  name: 'gateway:rerank:record-metering',
  services: service<GatewayServices>(),
  request: {
    needs: {
      upstream: required<UpstreamSnapshot>(),
      model: required<UpstreamModel>(),
    },
  },
  response: {
    needs: {
      response: required<Result<UpstreamProtocolResponse<'rerank'>, UpstreamOperationError<'rerank'>>>(),
      'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      'outbound.http.dialStartedAt': optional<number>(),
      rerankUsage: optional<RerankUsage>(),
    },
    consumes: ['rerankUsage'],
  },
  execute: async (req, scope) => {
    const res = await scope.next(req);
    const { rerankUsage, ...rest } = res;

    const entries: UsageEntry[] = [];
    if (rerankUsage !== undefined) {
      const identity = telemetryIdentity(req.upstream, req.model);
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
