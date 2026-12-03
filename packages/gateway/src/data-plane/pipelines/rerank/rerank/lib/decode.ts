import type { UsageQuantities } from '../../../../../repo/types.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  requestOnlyUsageMeasurement,
  type UsageMeasurement,
} from '../../../common/lib/usage-normalization.ts';
import type { ExtractedUsage, UsageExtractionContext } from '../../../common/stages/compute-usage.ts';
import { parseDecimalString, type RerankProtocol } from '@floway-dev/protocols/common';
import {
  decodeRerankResponse,
  parseRerankUsage,
  type CanonicalRerankRequest,
  type CanonicalRerankResponse,
} from '@floway-dev/protocols/rerank';

interface CachedDecodedRerank {
  readonly targetProtocol: RerankProtocol;
  readonly response: CanonicalRerankResponse;
}

// Keyed on the immutable upstream Uint8Array reference so egress validation
// and usage computation never parse the same cross-dialect response twice.
const decodedCrossDialectCache = new WeakMap<Uint8Array, CachedDecodedRerank>();

export type CrossDialectRerankDecodeResult =
  | { readonly ok: true; readonly value: CanonicalRerankResponse }
  | { readonly ok: false; readonly message: string };

export const decodeCrossDialectRerankBytes = (
  bytes: Uint8Array,
  targetProtocol: RerankProtocol,
  request: CanonicalRerankRequest,
): CrossDialectRerankDecodeResult => {
  const parsedJson = parseJsonBytes(bytes);
  if (!parsedJson.ok) {
    return { ok: false, message: `Invalid upstream rerank JSON response: ${parsedJson.message}` };
  }

  const decoded = decodeRerankResponse(targetProtocol, parsedJson.value);
  if (!decoded.ok) {
    return { ok: false, message: decoded.error.message };
  }

  if (request.returnDocuments === true) {
    for (const item of decoded.value.results) {
      if (request.documents[item.index] === undefined) {
        return {
          ok: false,
          message: `Rerank response result index ${item.index} is outside the request documents array`,
        };
      }
    }
  }

  decodedCrossDialectCache.set(bytes, { targetProtocol, response: decoded.value });
  return { ok: true, value: decoded.value };
};

const rerankUsageMeasurement = (
  usage: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>,
): UsageMeasurement => {
  const quantities: UsageQuantities = {};
  if (usage.searchUnits !== undefined) {
    quantities.rerank_searches = parseDecimalString(String(usage.searchUnits));
  }
  if (usage.totalTokens !== undefined) {
    quantities.input_tokens = parseDecimalString(String(usage.totalTokens));
  }
  const pricingFacts = usage.totalTokens === undefined ? {} : { inputTokens: usage.totalTokens };
  return { quantities, pricingFacts, dumpTokenUsage: null };
};

export const extractRerankUsage = (
  bytes: Uint8Array,
  context: UsageExtractionContext<'rerank'>,
): ExtractedUsage => {
  const targetProtocol = context.candidate.model.rerankTarget?.protocol;
  if (targetProtocol === undefined) {
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }

  const cached = decodedCrossDialectCache.get(bytes);
  if (cached?.targetProtocol === targetProtocol) {
    return { billableUsage: null, measurement: rerankUsageMeasurement(cached.response) };
  }

  const sourceProtocol = context.payload.sourceProtocol;
  const parsedJson = parseJsonBytes(bytes);
  if (!parsedJson.ok) {
    context.warn(
      `rerank: failed to parse same-protocol 2xx upstream body for ${sourceProtocol}; usage row will be request-only: ${parsedJson.message}`,
    );
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }

  let measured: Pick<CanonicalRerankResponse, 'searchUnits' | 'totalTokens'>;
  try {
    measured = parseRerankUsage(targetProtocol, parsedJson.value);
  } catch (error) {
    context.warn(
      `rerank: failed to parse same-protocol usage for ${sourceProtocol}; usage row will be request-only: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { billableUsage: null, measurement: requestOnlyUsageMeasurement() };
  }

  return { billableUsage: null, measurement: rerankUsageMeasurement(measured) };
};
