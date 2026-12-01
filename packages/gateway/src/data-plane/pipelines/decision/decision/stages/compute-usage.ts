import type { UsageQuantities } from '../../../../../repo/types.ts';
import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  requestOnlyUsageMeasurement,
  telemetryModelIdentity,
  type UsageMeasurement,
} from '../../../common/lib/usage.ts';
import { validateCrossDialectDecisionBody } from '../lib/validate-response.ts';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import { isJsonObject, parseDecimalString, type DecisionProtocol } from '@floway-dev/protocols/common';
import {
  parseDecisionUsage,
  type CanonicalDecisionRequest,
} from '@floway-dev/protocols/decision';
import type { UpstreamOutcome } from '@floway-dev/upstream';

// Floway bills decision models on input tokens only.
const decisionMeasurement = (inputTokens: number): UsageMeasurement => {
  const quantities: UsageQuantities = {
    input_tokens: parseDecimalString(String(inputTokens)),
  };
  return { quantities, pricingFacts: { inputTokens }, dumpTokenUsage: null };
};

const computeDecisionUsageEntries = (
  bytes: Uint8Array,
  sourceProtocol: DecisionProtocol,
  targetProtocol: DecisionProtocol | undefined,
  modelIdentity: ReturnType<typeof telemetryModelIdentity>,
  warn: (message: string) => void,
): readonly UsageEntry[] => {
  if (targetProtocol === undefined) {
    return [{ modelIdentity, billableUsage: null, measurement: requestOnlyUsageMeasurement() }];
  }

  const sameProtocol = sourceProtocol === targetProtocol;
  const parsedJson = parseJsonBytes(bytes, { preserveRawNumbers: true });
  if (!parsedJson.ok || !isJsonObject(parsedJson.value)) {
    if (sameProtocol) {
      warn(`decision: failed to parse 2xx upstream body for ${modelIdentity.model}; usage row will be request-only`);
      return [{ modelIdentity, billableUsage: null, measurement: requestOnlyUsageMeasurement() }];
    }
    return [];
  }

  const measured = parseDecisionUsage(parsedJson.value);
  let inputTokens = measured.inputTokens;
  if (inputTokens !== undefined && inputTokens < 0) {
    warn(`decision: negative usage.input_tokens (${inputTokens}) for ${modelIdentity.model}; usage row will be request-only`);
    inputTokens = undefined;
  }

  // Retain observed upstream input tokens even if cross-dialect validation
  // later turns the response into a 502; emit nothing when cross-dialect
  // validation fails with no valid usage.
  if (!sameProtocol && inputTokens === undefined) {
    const validated = validateCrossDialectDecisionBody(targetProtocol, parsedJson.value, sourceProtocol);
    if (!validated.ok) return [];
  }

  return [{
    modelIdentity,
    billableUsage: null,
    measurement: inputTokens === undefined ? requestOnlyUsageMeasurement() : decisionMeasurement(inputTokens),
  }];
};

export const decisionComputeUsageStage = gatewayOperationFacts<'decision'>().defineStage({
  name: 'decision:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<CanonicalDecisionRequest>(),
      },
    },
    response: {
      needs: {
        outcome: required<UpstreamOutcome<'decision'>>(),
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
      ? computeDecisionUsageEntries(
          back.outcome.value,
          facts.payload.sourceProtocol,
          facts.candidate.model.decisionTarget?.protocol,
          modelIdentity,
          msg => scope.log.warn(msg),
        )
      : [];

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => entries);
    return { ...rest, usage };
  },
});
