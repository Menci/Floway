import { tokenUsageFromBillableUsage, type BillableUsage } from '../../../../shared/metering/usage.ts';
import { requestOnlyUsageEntry, usageEntryFromTokenUsage, type StreamUsageAccumulator } from '../../../common/index.ts';
import type { MeteredModelIdentity } from '@floway-dev/gateway-contracts';

// Cumulative usage survives an interrupted stream. Without a reading, only a
// normally completed request counts towards request-based pricing.
export const latestBillableUsage = <Event>(
  identity: MeteredModelIdentity,
  read: (event: Event) => BillableUsage | null,
): StreamUsageAccumulator<Event> => {
  let latest: BillableUsage | null = null;
  return {
    observe: event => {
      latest = read(event) ?? latest;
    },
    finish: ({ completedNormally }) => {
      if (latest !== null) return [usageEntryFromTokenUsage(identity, tokenUsageFromBillableUsage(latest))];
      return completedNormally ? [requestOnlyUsageEntry(identity)] : [];
    },
  };
};
