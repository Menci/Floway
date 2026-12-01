import {
  requestOnlyUsageMeasurement,
  tokenUsageFromBillableUsage,
  tokenUsageMeasurement,
  type UsageMeasurement,
} from '../../../common/lib/telemetry/usage.ts';
import type { StreamUsageReader } from '../../../common/stages/compute-usage.ts';
import type { BillableUsage } from '@floway-dev/protocols/common';
import type { ProtocolStreamError } from '@floway-dev/upstream';

export const chatUsageReader = <Event>(
  open: () => (event: Event) => BillableUsage | null,
  isComplete: (event: Event) => boolean,
  decodeErrorEvent?: (error: ProtocolStreamError) => Event | undefined,
  isInBandErrorEvent?: (event: Event) => boolean,
): (() => StreamUsageReader<Event>) => () => {
  const read = open();
  let latest: readonly UsageMeasurement[] | undefined;
  let sawInBandError = false;
  const observe = (event: Event): void => {
    const usage = read(event);
    if (usage !== null) latest = [tokenUsageMeasurement(tokenUsageFromBillableUsage(usage))];
  };
  return {
    frame(event) {
      if (isInBandErrorEvent?.(event)) sawInBandError = true;
      observe(event);
      return isComplete(event) ? latest : undefined;
    },
    done: () => latest ?? (sawInBandError ? null : [requestOnlyUsageMeasurement()]),
    error(error) {
      const event = decodeErrorEvent?.(error);
      if (event !== undefined) observe(event);
      return latest;
    },
  };
};
