import type { UsageQuantities } from '../../../../repo/types.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import type { TelemetryModelIdentity } from '../../../shared/telemetry/types.ts';
import { telemetryIdentity, type UsageEntry } from '../../common/index.ts';
import {
  defineStep,
  err,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  parseDecimalString,
  type RerankSourceProtocol,
} from '@floway-dev/protocols/common';
import {
  parseRerankResponse,
  parseRerankUsage,
  renderRerankResponse,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

type RerankUsage = Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;

const rerankUsageEntries = (
  identity: TelemetryModelIdentity,
  usage: RerankUsage,
): readonly UsageEntry[] => {
  const quantities: UsageQuantities = {};
  if (usage.searchUnits !== undefined) {
    quantities.rerank_searches = parseDecimalString(String(usage.searchUnits));
  }
  if (usage.totalTokens !== undefined) {
    quantities.input_tokens = parseDecimalString(String(usage.totalTokens));
  }
  const pricingFacts = usage.totalTokens === undefined ? {} : { inputTokens: usage.totalTokens };
  return [{
    identity,
    quantities,
    pricingFacts,
    dumpTokenUsage: null,
  }];
};

// Inspects buffered upstream responses, emits gateway `usageEntries`, and
// performs cross-dialect response translation below metering. Cross-dialect
// parse/validation/render failures become ordinary 502 upstream errors so
// performance settles as failed while any already-parsed upstream usage is
// still billed.
export const createDecodeRerankResponseStage = (sourceProtocol: RerankSourceProtocol) =>
  defineStep({
    name: `gateway:rerank:${sourceProtocol}:decode-response`,
    request: {
      needs: {
        upstream: required<UpstreamSnapshot>(),
        model: required<UpstreamModel>(),
        payload: required<CanonicalRerankRequest>(),
      },
    },
    response: {
      needs: {
        response: required<Result<UpstreamProtocolResponse<'rerank'>, UpstreamOperationError<'rerank'>>>(),
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
      },
      provides: {
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        response: required<Result<UpstreamProtocolResponse<'rerank'>, UpstreamOperationError<'rerank'>>>(),
        usageEntries: optional<readonly UsageEntry[]>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const headResult = res['outbound.http.head'];
      if (!headResult.ok) {
        throw new Error(`gateway:rerank:${sourceProtocol}:decode-response: successful response arrived without outbound.http.head`);
      }

      const target = req.model.rerankTarget;
      if (target === undefined) {
        throw new Error(`Rerank model ${req.model.id} has no outbound target`);
      }

      const identity = telemetryIdentity(req.upstream, req.model);
      const head = headResult.value;
      const body = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;

      if (sameProtocol) {
        if (body.kind !== 'json') {
          scope.log.warn(
            `rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only`,
            { bodyKind: body.kind },
          );
          return { ...res, usageEntries: rerankUsageEntries(identity, {}) };
        }
        try {
          const measuredUsage = parseRerankUsage(target.protocol, body.value);
          return { ...res, usageEntries: rerankUsageEntries(identity, measuredUsage) };
        } catch (error) {
          scope.log.warn(
            `rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only`,
            { error },
          );
          return { ...res, usageEntries: rerankUsageEntries(identity, {}) };
        }
      }

      let measuredUsage: RerankUsage = {};
      try {
        if (body.kind !== 'json') {
          throw new Error('Rerank response body must be valid JSON');
        }
        measuredUsage = parseRerankUsage(target.protocol, body.value);
        const canonical = parseRerankResponse(target.protocol, body.value);
        const rendered = renderRerankResponse(sourceProtocol, target.protocol, canonical, req.payload);
        return {
          ...res,
          response: ok({ kind: 'json', value: rendered }),
          usageEntries: rerankUsageEntries(identity, measuredUsage),
        };
      } catch (error) {
        return {
          ...res,
          'outbound.http.head': ok({ status: 502, headers: head.headers }),
          response: err({ kind: 'protocol', error: { error: { ...toInternalDebugError(error) } } }),
          usageEntries: rerankUsageEntries(identity, measuredUsage),
        };
      }
    },
  });
