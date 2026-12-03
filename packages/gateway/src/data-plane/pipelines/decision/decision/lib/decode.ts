import type { UsageQuantities } from '../../../../../repo/types.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  requestOnlyUsageMeasurement,
  type UsageMeasurement,
} from '../../../common/lib/usage-normalization.ts';
import type { ExtractedUsage, UsageExtractionContext } from '../../../common/stages/compute-usage.ts';
import {
  isJsonObject,
  parseDecimalString,
  type DecisionProtocol,
} from '@floway-dev/protocols/common';
import {
  decodeDecisionResponse,
  parseDecisionUsage,
  type CanonicalDecisionResponse,
} from '@floway-dev/protocols/decision';

interface CachedDecodedDecision {
  readonly targetProtocol: DecisionProtocol;
  readonly response: CanonicalDecisionResponse;
}

// Keyed on the immutable upstream Uint8Array reference so egress validation
// and usage computation never parse the same cross-dialect response twice.
const decodedCrossDialectCache = new WeakMap<Uint8Array, CachedDecodedDecision>();

export type CrossDialectDecisionDecodeResult =
  | { readonly ok: true; readonly value: CanonicalDecisionResponse }
  | { readonly ok: false; readonly message: string };

export const decodeCrossDialectDecisionBytes = (
  bytes: Uint8Array,
  targetProtocol: DecisionProtocol,
  sourceProtocol: DecisionProtocol,
): CrossDialectDecisionDecodeResult => {
  // Raw-number parsing preserves each probability's exact wire digits so a
  // cross-dialect render emits them unchanged.
  const parsedJson = parseJsonBytes(bytes, { preserveRawNumbers: true });
  if (!parsedJson.ok) {
    return { ok: false, message: `Invalid upstream decision JSON response: ${parsedJson.message}` };
  }

  const decoded = decodeDecisionResponse(targetProtocol, parsedJson.value);
  if (!decoded.ok) {
    return { ok: false, message: decoded.error.message };
  }

  if (sourceProtocol === 'typesafe-systemone') {
    const refusal = decoded.value.answers.find(answer => answer.type === 'refusal');
    if (refusal !== undefined) {
      return {
        ok: false,
        message: `answers.${refusal.name} is a refusal, which System One cannot express`,
      };
    }
  }

  decodedCrossDialectCache.set(bytes, { targetProtocol, response: decoded.value });
  return { ok: true, value: decoded.value };
};

// Floway bills decision models on input tokens only.
const decisionUsageMeasurement = (inputTokens: number): UsageMeasurement => {
  const quantities: UsageQuantities = {
    input_tokens: parseDecimalString(String(inputTokens)),
  };
  return { quantities, pricingFacts: { inputTokens }, dumpTokenUsage: null };
};

const extractUsageFromBody = (
  body: Record<string, unknown>,
  modelId: string,
  warn: (message: string) => void,
): ExtractedUsage => {
  const measured = parseDecisionUsage(body);
  let inputTokens = measured.inputTokens;
  if (inputTokens !== undefined && inputTokens < 0) {
    warn(`decision: negative usage.input_tokens (${inputTokens}) for ${modelId}; usage row will be request-only`);
    inputTokens = undefined;
  }
  return {
    billableUsage: null,
    measurement: inputTokens === undefined ? requestOnlyUsageMeasurement() : decisionUsageMeasurement(inputTokens),
  };
};

export const extractDecisionUsage = (
  bytes: Uint8Array,
  context: UsageExtractionContext<'decision'>,
): ExtractedUsage => {
  const targetProtocol = context.candidate.model.decisionTarget?.protocol;
  if (targetProtocol === undefined) {
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }

  const cached = decodedCrossDialectCache.get(bytes);
  if (cached?.targetProtocol === targetProtocol) {
    return extractUsageFromBody(cached.response.raw, context.candidate.model.id, context.warn);
  }

  const parsedJson = parseJsonBytes(bytes, { preserveRawNumbers: true });
  if (!parsedJson.ok || !isJsonObject(parsedJson.value)) {
    context.warn(`decision: failed to parse 2xx upstream body for ${context.candidate.model.id}; usage row will be request-only`);
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }

  return extractUsageFromBody(parsedJson.value, context.candidate.model.id, context.warn);
};
