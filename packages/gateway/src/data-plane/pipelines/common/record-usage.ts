import {
  gatewayBaseFacts,
  type GatewayBaseRequestFacts,
  type GatewayBaseResponseFacts,
  type GatewayServices,
  type UsageEntry,
} from './facts.ts';
import type { TokenUsage } from '../../../repo/types.ts';
import { recordUsage } from '../../shared/telemetry/usage.ts';
import { required, type Stage } from '@floway-dev/pipeline';

const NUMERIC_TOKEN_KEYS = [
  'input',
  'input_cache_read',
  'input_cache_write',
  'input_cache_write_1h',
  'input_image',
  'output',
  'output_image',
] as const satisfies readonly Exclude<keyof TokenUsage, 'tier'>[];

const mergeDumpTokenUsages = (entries: readonly UsageEntry[]): TokenUsage | null => {
  let sawAny = false;
  const totals: TokenUsage = {};
  for (const entry of entries) {
    const tokenUsage = entry.dumpTokenUsage;
    if (tokenUsage === null) continue;
    sawAny = true;
    for (const key of NUMERIC_TOKEN_KEYS) {
      const value = tokenUsage[key];
      if (value !== undefined) {
        totals[key] = (totals[key] ?? 0) + value;
      }
    }
    if (tokenUsage.tier !== undefined) {
      totals.tier = tokenUsage.tier;
    }
  }
  return sawAny ? totals : null;
};

// Consumes `usage` inside egress, feeds the per-run dump collector directly,
// and persists every UsageEntry via `scope.detach` against `gatewayRepo`.
export const recordUsageStage: Stage<
  GatewayBaseRequestFacts,
  GatewayBaseResponseFacts,
  GatewayServices,
  'through'
> = gatewayBaseFacts.defineStage({
  name: 'gateway:record-usage',
  through: {
    response: {
      needs: { usage: required },
      consumes: ['usage'],
    },
  },
  execute: async (facts, scope) => {
    const answer = await scope.next(facts);
    const { usage, ...rest } = answer;
    // Call `scope.read` synchronously before `scope.detach` while the stage
    // scope is open; `WorkerScope` exposes only `log` and `services`.
    const usagePromise = scope.read(usage);
    const keyId = scope.services.auth.apiKey.id;
    const dump = scope.services.dump;

    let dumpStamped = false;
    const stampDump = (entries: readonly UsageEntry[]): void => {
      if (dumpStamped || dump === null || entries.length === 0) return;
      dumpStamped = true;
      const last = entries.at(-1)!;
      dump.success(last.identity, mergeDumpTokenUsages(entries));
    };

    if (dump !== null) {
      dump.trackMetadata(usagePromise.then(stampDump, () => {}));
    }

    scope.detach(async workerScope => {
      const entries = await usagePromise;
      if (entries.length === 0) return;
      stampDump(entries);
      for (const entry of entries) {
        await recordUsage(
          keyId,
          entry.identity,
          entry.quantities,
          entry.pricingFacts,
          workerScope.services.gatewayRepo,
        );
      }
    });

    return rest;
  },
});
