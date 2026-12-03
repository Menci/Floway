import { gatewayBaseFacts, type UsageEntry } from '../facts.ts';
import { recordUsageEntry } from '../lib/usage-normalization.ts';
import { required, type Deferred } from '@floway-dev/pipeline';

// Observes the deferred billable usage list and immediately schedules storage
// via `detach` for every billable entry as soon as it settles, including losing
// failover candidates and partial mid-stream usage.
export const recordUsageStage = gatewayBaseFacts.defineStage({
  name: 'record-usage',
  through: {
    response: {
      needs: {
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      provides: {
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const keyId = scope.services.auth.apiKey.id;
    const usage = scope.wrapDeferred(back.usage, async (innerUsage, producer) => {
      const entries = await producer.read(innerUsage);
      if (entries.length > 0) {
        producer.detach(async worker => {
          for (const entry of entries) {
            await recordUsageEntry(worker.services.gatewayRepo, keyId, entry);
          }
        });
      }
      return entries;
    });
    return { ...back, usage };
  },
});
