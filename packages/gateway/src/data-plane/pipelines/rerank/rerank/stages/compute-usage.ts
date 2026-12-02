import type { UsageQuantities } from '../../../../../repo/types.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  requestOnlyUsageMeasurement,
  telemetryModelIdentity,
  type UsageMeasurement,
} from '../../../common/lib/usage.ts';
import { validateCrossDialectRerankBody } from '../lib/validate-response.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import { parseDecimalString, type RerankProtocol } from '@floway-dev/protocols/common';
import {
  parseRerankUsage,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';
import type { UpstreamOutcome } from '@floway-dev/upstream';

const rerankMeasurement = (
  usage: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'> | undefined,
): UsageMeasurement => {
  const quantities: UsageQuantities = {};
  if (usage?.searchUnits !== undefined) {
    quantities.rerank_searches = parseDecimalString(String(usage.searchUnits));
  }
  if (usage?.totalTokens !== undefined) {
    quantities.input_tokens = parseDecimalString(String(usage.totalTokens));
  }
  const pricingFacts = usage?.totalTokens === undefined ? {} : { inputTokens: usage.totalTokens };
  return { quantities, pricingFacts, dumpTokenUsage: null };
};

const hasObservedRerankUsage = (
  usage: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>,
): boolean => usage.searchUnits !== undefined || usage.totalTokens !== undefined;

const computeRerankUsageEntries = (
  bytes: Uint8Array,
  request: CanonicalRerankRequest,
  targetProtocol: RerankProtocol | undefined,
  modelIdentity: ReturnType<typeof telemetryModelIdentity>,
  warn: (message: string) => void,
): readonly UsageEntry[] => {
  if (targetProtocol === undefined) {
    return [{ modelIdentity, billableUsage: null, measurement: requestOnlyUsageMeasurement() }];
  }

  const sourceProtocol = request.sourceProtocol;
  const sameProtocol = sourceProtocol === targetProtocol;
  const parsedJson = parseJsonBytes(bytes);
  if (!parsedJson.ok) {
    if (sameProtocol) {
      warn(`rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only: ${parsedJson.message}`);
      return [{ modelIdentity, billableUsage: null, measurement: requestOnlyUsageMeasurement() }];
    }
    return [];
  }

  let measured: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;
  try {
    measured = parseRerankUsage(targetProtocol, parsedJson.value);
  } catch (error) {
    if (sameProtocol) {
      warn(`rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only: ${error instanceof Error ? error.message : String(error)}`);
      return [{ modelIdentity, billableUsage: null, measurement: requestOnlyUsageMeasurement() }];
    }
    return [];
  }

  // On a cross-protocol response that will become a 502 upstream error, retain
  // any usage the upstream already reported, or emit nothing if none was present.
  if (!sameProtocol && !hasObservedRerankUsage(measured)) {
    const validated = validateCrossDialectRerankBody(targetProtocol, parsedJson.value, request);
    if (!validated.ok) return [];
  }

  return [{
    modelIdentity,
    billableUsage: null,
    measurement: rerankMeasurement(measured),
  }];
};

export const rerankComputeUsageStage = gatewayOperationFacts<'rerank'>().defineStage({
  name: 'rerank:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalRerankRequest>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'rerank'>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { usageModelKey, ...rest } = back;
    const modelIdentity = telemetryModelIdentity(facts.candidate, usageModelKey);

    const entries: readonly UsageEntry[] = back.outcome.kind === 'result'
      ? computeRerankUsageEntries(
          back.outcome.value,
          facts.payload,
          facts.candidate.model.rerankTarget?.protocol,
          modelIdentity,
          msg => scope.log.warn(msg),
        )
      : [];

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => entries);
    return { ...rest, usage };
  },
});
