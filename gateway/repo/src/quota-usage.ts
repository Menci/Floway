import type { QuotaUsageWindow, UsageCharge, UsageSettlement } from './types.ts';
import { METRICS_HOUR_MS, metricsHourKey } from '@floway-dev/gateway-contracts';
import type { UsageRecord } from '@floway-dev/gateway-contracts';
import { addDecimalStrings, decimalStringIsZero, multiplyDecimalStrings, parseNonNegativeDecimalString } from '@floway-dev/pricing';

const floorHour = (timestamp: number) => Math.floor(timestamp / METRICS_HOUR_MS) * METRICS_HOUR_MS;
export const usageHourAt = (timestamp: number) => metricsHourKey(floorHour(timestamp));

export const quotaUsageBounds = ({ start, through }: QuotaUsageWindow) => {
  const hourStart = floorHour(start);
  const boundary = hourStart === start ? null : {
    hour: metricsHourKey(hourStart),
    from: hourStart,
    end: hourStart + METRICS_HOUR_MS,
  };
  return {
    boundary,
    firstFullHour: metricsHourKey(boundary?.end ?? start),
    endHour: metricsHourKey(floorHour(through) + METRICS_HOUR_MS),
  };
};

export const assertSettlementForUsage = (record: UsageRecord, settlement: UsageSettlement): void => {
  if (record.requests !== 1 || record.keyId !== settlement.keyId || record.upstream !== settlement.upstream
    || record.hour !== usageHourAt(settlement.timestamp)) {
    throw new TypeError('Floway: usage settlement must match one request in its hourly bucket');
  }
};

export const addUsageCharges = (a: UsageCharge, b: UsageCharge): UsageCharge => ({
  spentUsd: addDecimalStrings(a.spentUsd, b.spentUsd),
  unpriced: a.unpriced || b.unpriced,
});

export const usageChargeForTerms = (terms: readonly { quantity: string; unitPrice: string | null; occurrences: number }[]): UsageCharge => {
  let spentUsd = '0';
  let unpriced = false;
  for (const { quantity: raw, unitPrice, occurrences } of terms) {
    if (!Number.isSafeInteger(occurrences) || occurrences <= 0) throw new RangeError('Invalid usage cost occurrence count');
    const quantity = parseNonNegativeDecimalString(raw, 'usage cost quantity');
    if (decimalStringIsZero(quantity)) continue;
    if (unitPrice === null) unpriced = true;
    else spentUsd = addDecimalStrings(spentUsd, multiplyDecimalStrings(
      multiplyDecimalStrings(quantity, parseNonNegativeDecimalString(unitPrice, 'usage cost unit price')),
      String(occurrences),
    ));
  }
  return { spentUsd, unpriced };
};
