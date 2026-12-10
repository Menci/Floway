import type { TokenUsage } from '../../../../repo/types.ts';
import { toInternalDebugError } from '../../../shared/internal-error.ts';
import type { TelemetryModelIdentity } from '../../../shared/telemetry/types.ts';
import { tokenUsage } from '../../../shared/telemetry/usage.ts';
import {
  requestOnlyUsageEntry,
  telemetryIdentity,
  usageEntryFromTokenUsage,
  type UsageEntry,
} from '../../common/index.ts';
import {
  defineStep,
  err,
  ok,
  optional,
  required,
  type Result,
} from '@floway-dev/pipeline';
import {
  isJsonObject,
  splitInclusiveInputTokens,
  type DecisionProtocol,
} from '@floway-dev/protocols/common';
import {
  parseDecisionResponse,
  parseDecisionUsage,
  renderDecisionResponse,
  type DecisionUsage as ProtocolDecisionUsage,
} from '@floway-dev/protocols/decision';
import type {
  HttpResponseHead,
  HttpTransportFailure,
  UpstreamModel,
  UpstreamOperationError,
  UpstreamProtocolResponse,
  UpstreamSnapshot,
} from '@floway-dev/upstream';

// Decision models bill disjoint input and prompt-caching tokens; output tokens
// carry no charge and are omitted from the settled TokenUsage.
const decisionTokenUsage = (usage: ProtocolDecisionUsage): TokenUsage | null => {
  if (usage.inputTokens === undefined) return null;
  const { input, cacheRead, cacheWrite } = splitInclusiveInputTokens(
    usage.inputTokens,
    usage.cachedTokens,
    usage.cacheWriteTokens,
  );
  return tokenUsage({
    input,
    input_cache_read: cacheRead,
    input_cache_write: cacheWrite,
  });
};

const decisionUsageEntries = (
  identity: TelemetryModelIdentity,
  tokens: TokenUsage | null,
): readonly UsageEntry[] => [
  tokens === null
    ? requestOnlyUsageEntry(identity)
    : usageEntryFromTokenUsage(identity, tokens),
];

// Inspects buffered upstream responses (parsed with raw-number preservation)
// so cross-dialect renders emit probability tokens unchanged. Usage validation
// (including inclusive prompt-caching bounds) runs before same-protocol pass-
// through so invalid upstream usage becomes an ordinary 502 error. Cross-
// dialect parse/render failures also become 502 upstream errors while emitting
// any already-parsed valid usage for billing.
export const createDecodeDecisionResponseStage = (sourceProtocol: DecisionProtocol) =>
  defineStep({
    name: `gateway:decision:${sourceProtocol}:decode-response`,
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
      },
      provides: {
        'outbound.http.head': required<Result<HttpResponseHead, HttpTransportFailure>>(),
        response: required<Result<UpstreamProtocolResponse<'decision'>, UpstreamOperationError<'decision'>>>(),
        usageEntries: optional<readonly UsageEntry[]>(),
      },
    },
    execute: async (req, scope) => {
      const res = await scope.next(req);
      if (!res.response.ok) return res;

      const headResult = res['outbound.http.head'];
      if (!headResult.ok) {
        throw new Error(`gateway:decision:${sourceProtocol}:decode-response: successful response arrived without outbound.http.head`);
      }

      const target = req.model.decisionTarget;
      if (target === undefined) {
        throw new Error(`Decision model ${req.model.id} has no outbound target`);
      }

      const identity = telemetryIdentity(req.upstream, req.model);
      const head = headResult.value;
      const body = res.response.value;
      const sameProtocol = sourceProtocol === target.protocol;
      const rejectAsBadGateway = (error: unknown) => ({
        'outbound.http.head': ok({ status: 502, headers: head.headers }),
        response: err({ kind: 'protocol' as const, error: { error: { ...toInternalDebugError(error) } } }),
      });

      if (body.kind !== 'json' || !isJsonObject(body.value)) {
        if (sameProtocol) {
          if (body.kind !== 'json') {
            scope.log.warn(
              `decision: failed to parse 2xx upstream body for ${req.model.id}; usage row will be request-only`,
              { bodyKind: body.kind },
            );
          } else {
            scope.log.warn(
              `decision: non-object 2xx upstream body for ${req.model.id}; usage row will be request-only`,
            );
          }
          return { ...res, usageEntries: decisionUsageEntries(identity, null) };
        }

        const error = new Error(
          body.kind !== 'json'
            ? 'Decision response body must be valid JSON'
            : 'Decision response body must be an object',
        );
        return {
          ...res,
          ...rejectAsBadGateway(error),
          usageEntries: decisionUsageEntries(identity, null),
        };
      }

      let measuredTokens: TokenUsage | null;
      try {
        measuredTokens = decisionTokenUsage(parseDecisionUsage(body.value));
      } catch (error) {
        return {
          ...res,
          ...rejectAsBadGateway(error),
        };
      }

      const usageEntries = decisionUsageEntries(identity, measuredTokens);
      if (sameProtocol) {
        return { ...res, usageEntries };
      }

      try {
        const canonical = parseDecisionResponse(target.protocol, body.value);
        const rendered = renderDecisionResponse(sourceProtocol, canonical);
        return {
          ...res,
          response: ok({ kind: 'json', value: rendered }),
          usageEntries,
        };
      } catch (error) {
        return {
          ...res,
          ...rejectAsBadGateway(error),
          usageEntries,
        };
      }
    },
  });
