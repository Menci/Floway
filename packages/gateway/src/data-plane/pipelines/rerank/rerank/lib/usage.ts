import type { UsageQuantities } from '../../../../../repo/types.ts';
import { parseJsonRequestBody } from '../../../common/lib/parse-body.ts';
import { requestOnlyUsageMeasurement, type UsageMeasurement } from '../../../common/lib/telemetry/usage.ts';
import type { ComputeUsageContext } from '../../../common/stages/compute-usage.ts';
import { isJsonObject, parseDecimalString } from '@floway-dev/protocols/common';
import { decodeRerankResponse, parseRerankUsage, RerankResponseValidationError } from '@floway-dev/protocols/rerank';
import type { UpstreamResult } from '@floway-dev/upstream';

const toRerankMeasurement = (usage: { readonly searchUnits?: number; readonly totalTokens?: number }): UsageMeasurement => {
  const quantities: UsageQuantities = {};
  if (usage.searchUnits !== undefined) quantities.rerank_searches = parseDecimalString(String(usage.searchUnits));
  if (usage.totalTokens !== undefined) quantities.input_tokens = parseDecimalString(String(usage.totalTokens));
  return {
    quantities,
    pricingFacts: usage.totalTokens === undefined ? {} : { inputTokens: usage.totalTokens },
    dumpTokenUsage: null,
  };
};

export const measureRerankResult = (
  result: UpstreamResult<'rerank'>,
  context: ComputeUsageContext<'rerank'>,
): readonly UsageMeasurement[] | null => {
  const target = context.model.rerankTarget;
  if (target === undefined) throw new Error(`Rerank model ${context.model.id} has no outbound target`);

  const sameProtocol = context.payload.sourceProtocol === target.protocol;
  if (!(result instanceof Uint8Array)) {
    if (sameProtocol || result.searchUnits !== undefined || result.totalTokens !== undefined) {
      return [toRerankMeasurement(result)];
    }
    return result.results.some(({ index }) => index >= context.payload.documents.length)
      ? null
      : [requestOnlyUsageMeasurement()];
  }

  const parsed = parseJsonRequestBody(result);
  if (!parsed.ok) {
    if (!sameProtocol) return null;
    context.log.warn(`Malformed JSON in successful rerank response: ${parsed.error.message}`);
    return [requestOnlyUsageMeasurement()];
  }
  if (!isJsonObject(parsed.value)) {
    if (!sameProtocol) return null;
    context.log.warn('Malformed JSON in successful rerank response: expected a JSON object');
    return [requestOnlyUsageMeasurement()];
  }

  let reported: ReturnType<typeof parseRerankUsage>;
  try {
    reported = parseRerankUsage(target.protocol, parsed.value);
  } catch (error) {
    if (!(error instanceof RerankResponseValidationError)) throw error;
    if (!sameProtocol) return null;
    context.log.warn(`Invalid rerank usage in a successful response: ${error.message}`);
    return [requestOnlyUsageMeasurement()];
  }

  // Record billable upstream usage even if cross-protocol result item validation later fails.
  if (sameProtocol || reported.searchUnits !== undefined || reported.totalTokens !== undefined) {
    return [toRerankMeasurement(reported)];
  }

  const decoded = decodeRerankResponse(target.protocol, parsed.value);
  if (!decoded.ok || decoded.value.results.some(({ index }) => index >= context.payload.documents.length)) {
    return null;
  }
  return [requestOnlyUsageMeasurement()];
};
