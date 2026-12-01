import type { UsageObservation } from '../facts.ts';
import { recordUsage } from '../lib/telemetry/usage.ts';
import type { GatewayServices } from '../services.ts';
import { defineFacts, required, type Deferred } from '@floway-dev/pipeline';
import type { TelemetryModelIdentity, UpstreamModelSnapshot, UpstreamSnapshot } from '@floway-dev/upstream';

const { defineStage } = defineFacts<
  {
    model: UpstreamModelSnapshot;
    upstream: UpstreamSnapshot;
  },
  {
    usage: Deferred<UsageObservation>;
  },
  Pick<GatewayServices, 'repo' | 'auth'>
>();

export const storeUsage = defineStage({
  name: 'store-usage',
  through: {
    request: {
      needs: {
        model: required<UpstreamModelSnapshot>(),
        upstream: required<UpstreamSnapshot>(),
      },
      provides: {},
      consumes: [],
    },
    response: {
      needs: { usage: required<Deferred<UsageObservation>>() },
      provides: { usage: required<Deferred<UsageObservation>>() },
      consumes: [],
    },
  },
  async execute(facts, scope) {
    const answer = await scope.next(facts);
    const { model, upstream } = facts;
    const usage = scope.wrapDeferred(answer.usage, async (source, producer) => {
      const observed = await producer.read(source);
      if (observed.kind === 'observed' && 'modelKey' in observed) {
        const identity: TelemetryModelIdentity = {
          model: model.id,
          upstream: upstream.id,
          modelKey: observed.modelKey,
          pricing: model.pricing ?? null,
        };
        for (const entry of observed.usage) {
          producer.detach(async worker => {
            try {
              await recordUsage(
                worker.services.repo,
                worker.services.auth.apiKey.id,
                identity,
                entry.quantities,
                entry.pricingFacts,
              );
            } catch (error) {
              worker.log.withError(error).error('Failed to record usage');
              throw error;
            }
          });
        }
      }
      return observed;
    });
    return { ...answer, usage };
  },
});
