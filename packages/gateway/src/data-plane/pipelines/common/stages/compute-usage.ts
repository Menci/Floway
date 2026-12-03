import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../facts.ts';
import { telemetryModelIdentity, type UsageMeasurement } from '../lib/usage-normalization.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type { BillableUsage } from '@floway-dev/protocols/common';
import type {
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamPayload,
  UpstreamResult,
  UpstreamStreamItem,
} from '@floway-dev/upstream';

export type ExtractedUsage =
  | { readonly billableUsage: BillableUsage | null; readonly measurement?: UsageMeasurement }
  | null;

export interface UsageExtractionContext<Op extends UpstreamOperation> {
  readonly payload: UpstreamPayload<Op>;
  readonly http: HttpResponseFact | null;
  readonly candidate: ModelCandidate;
  readonly warn: (message: string) => void;
}

export interface ComputeUsageStageOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly extractFromResult?: (
    value: UpstreamResult<Op>,
    context: UsageExtractionContext<Op>,
  ) => ExtractedUsage;
  readonly createStreamReader?: (
    context: UsageExtractionContext<Op>,
  ) => (item: UpstreamStreamItem<Op>) => ExtractedUsage;
}

const toUsageEntry = (
  modelIdentity: ReturnType<typeof telemetryModelIdentity>,
  extracted: ExtractedUsage,
): UsageEntry => ({
  modelIdentity,
  billableUsage: extracted?.billableUsage ?? null,
  ...(extracted?.measurement !== undefined ? { measurement: extracted.measurement } : {}),
});

// Shared generic egress metering stage for every billable operation.
// Observes authoritative normalized upstream usage on both scalar and streaming
// outcomes, retains any already-observed upstream usage regardless of later
// abort or failure, and emits a single empty-quantities request entry when an
// upstream succeeds without reporting tokens.
export const createComputeUsageStage = <Op extends UpstreamOperation>(
  options: ComputeUsageStageOptions<Op>,
) => gatewayOperationFacts<Op>().defineStage({
  name: options.name ?? 'compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
        payload: required<UpstreamPayload<Op>>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<Op>>(),
        usage: required<Deferred<readonly UsageEntry[]>>(),
      },
      consumes: ['usageModelKey'],
    },
  },
  execute: async (facts, scope) => {
    const back = await scope.next(facts);
    const { usageModelKey, ...rest } = back;
    const modelIdentity = telemetryModelIdentity(facts.candidate, usageModelKey);

    if (back.outcome.kind === 'error') {
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => []);
      return { ...rest, usage };
    }

    if (back.outcome.kind === 'result') {
      const extracted = options.extractFromResult?.(back.outcome.value, {
        payload: facts.payload,
        http: back.http,
        candidate: facts.candidate,
        warn: message => scope.log.warn(message),
      }) ?? null;
      const entry = toUsageEntry(modelIdentity, extracted);
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [entry]);
      return { ...rest, usage };
    }

    let resolveUsage!: (entries: readonly UsageEntry[]) => void;
    let rejectUsage!: (reason: unknown) => void;
    const usagePromise = new Promise<readonly UsageEntry[]>((resolve, reject) => {
      resolveUsage = resolve;
      rejectUsage = reject;
    });
    // Suppress unhandled rejection while the deferred stays unopened in custody.
    void usagePromise.catch(() => undefined);

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const readItem = options.createStreamReader?.({
        payload: facts.payload,
        http: back.http,
        candidate: facts.candidate,
        warn: message => producer.log.warn(message),
      });
      let observed: ExtractedUsage = null;
      let reachedNormalEnd = false;
      let panicked = false;

      try {
        for await (const item of cursor) {
          if (!item.ok) {
            yield item;
            return;
          }
          if (readItem !== undefined) {
            const extracted = readItem(item.value);
            if (extracted !== null) observed = extracted;
          }
          yield item;
        }
        reachedNormalEnd = true;
      } catch (panic) {
        panicked = true;
        rejectUsage(panic);
        throw panic;
      } finally {
        if (!panicked) {
          if (observed !== null) {
            resolveUsage([toUsageEntry(modelIdentity, observed)]);
          } else if (reachedNormalEnd) {
            resolveUsage([{ modelIdentity, billableUsage: null }]);
          } else {
            resolveUsage([]);
          }
        }
      }
    });

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => await usagePromise);
    return {
      ...rest,
      outcome: { kind: 'stream', stream },
      usage,
    };
  },
});
