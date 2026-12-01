import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { requestOnlyUsageMeasurement, type UsageMeasurement } from '../../../common/lib/telemetry/usage.ts';
import type { ComputeUsageContext } from '../../../common/stages/compute-usage.ts';
import { isJsonObject, parseDecimalString } from '@floway-dev/protocols/common';
import { decodeDecisionResponse, parseDecisionUsage } from '@floway-dev/protocols/decision';
import type { UpstreamResult } from '@floway-dev/upstream';

const toDecisionMeasurement = (inputTokens: number | undefined): UsageMeasurement =>
  inputTokens === undefined
    ? requestOnlyUsageMeasurement()
    : {
        quantities: { input_tokens: parseDecimalString(String(inputTokens)) },
        pricingFacts: { inputTokens },
        dumpTokenUsage: null,
      };

export const measureDecisionResult = (
  result: UpstreamResult<'decision'>,
  context: ComputeUsageContext<'decision'>,
): readonly UsageMeasurement[] | null => {
  const target = context.model.decisionTarget;
  if (target === undefined) throw new Error(`Decision model ${context.model.id} has no outbound target`);

  const sameProtocol = context.payload.sourceProtocol === target.protocol;
  if (!(result instanceof Uint8Array)) {
    const { inputTokens } = parseDecisionUsage(result.raw);
    if (sameProtocol || inputTokens !== undefined) {
      return [toDecisionMeasurement(inputTokens)];
    }
    if (context.payload.sourceProtocol === 'typesafe-systemone' && result.answers.some(entry => entry.type === 'refusal')) {
      return null;
    }
    return [requestOnlyUsageMeasurement()];
  }
  const parsed = parseJsonRequestBody(result, { rawNumbers: true });
  if (!parsed.ok) {
    if (!sameProtocol) return null;
    context.log.warn(`Malformed JSON in successful decision response: ${parsed.error.message}`);
    return [requestOnlyUsageMeasurement()];
  }
  if (!isJsonObject(parsed.value)) {
    if (!sameProtocol) return null;
    context.log.warn('Malformed JSON in successful decision response: expected a JSON object');
    return [requestOnlyUsageMeasurement()];
  }
  const { inputTokens } = parseDecisionUsage(parsed.value);
  // Record billable upstream usage even if cross-protocol answer validation later fails.
  if (sameProtocol || inputTokens !== undefined) {
    return [toDecisionMeasurement(inputTokens)];
  }
  const decoded = decodeDecisionResponse(target.protocol, parsed.value);
  if (!decoded.ok) return null;
  if (context.payload.sourceProtocol === 'typesafe-systemone' && decoded.value.answers.some(entry => entry.type === 'refusal')) {
    return null;
  }
  return [requestOnlyUsageMeasurement()];
};
