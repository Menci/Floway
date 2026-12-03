import type { PerformanceDimensions, Repo } from '../../../../repo/types.ts';
import type { ModelCandidate } from '../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../facts.ts';
import { currentHour } from '../lib/usage-normalization.ts';
import type { HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import type {
  PerformanceOperation,
  UpstreamOperation,
  UpstreamOutcome,
  UpstreamStreamItem,
} from '@floway-dev/upstream';

export interface MeasurePerformanceStageOptions<Op extends UpstreamOperation> {
  readonly name?: string;
  readonly operation: PerformanceOperation;
  // Provided only on operations where performance records TTFT/TPOT (`chat`).
  readonly isFirstOutputToken?: (item: UpstreamStreamItem<Op>) => boolean;
  // Marks protocol-level terminal completion before stream EOF so a later host
  // teardown abort still records success.
  readonly isTerminalComplete?: (item: UpstreamStreamItem<Op>) => boolean;
  // Stateful per-stream alternative to `isTerminalComplete` for protocols whose
  // terminal completion depends on accumulating multiple events (e.g. multi-candidate Gemini).
  readonly createTerminalCompleteObserver?: () => (item: UpstreamStreamItem<Op>) => boolean;
  // Provided only for protocols that emit in-band errors on `Ok` frames (such
  // as OpenAI Responses `response.incomplete` with a non-null error).
  readonly isInBandError?: (item: UpstreamStreamItem<Op>) => boolean;
}

const writePerformanceRecord = async (
  repo: Pick<Repo, 'performance'>,
  dims: PerformanceDimensions,
  sample: {
    readonly failed: boolean;
    readonly ttftMs: number | null;
    readonly firstOutputTokenAt: number | null;
    readonly outputTokens: number;
    readonly finishedAt: number;
  },
): Promise<void> => {
  if (
    dims.operation !== 'chat'
    || sample.ttftMs === null
    || sample.firstOutputTokenAt === null
    || (sample.failed && sample.outputTokens === 0)
  ) {
    if (sample.failed) {
      await repo.performance.recordZeroOutputError(dims);
    } else {
      await repo.performance.recordNeutral(dims);
    }
    return;
  }

  const success = !sample.failed;
  if (sample.outputTokens < 2) {
    await repo.performance.recordSample({ ...dims, ttftMs: sample.ttftMs, success });
    return;
  }

  // Estimate inter-token generation interval using `outputTokens - 1` per OTel
  // GenAI `gen_ai.server.time_per_output_token`:
  // https://github.com/open-telemetry/semantic-conventions-genai/blob/953dd22e3cecd3a397d742c349d2435d59c8b771/docs/gen-ai/gen-ai-metrics.md#metric-gen_aiservertime_per_output_token
  const streamDeltaMs = sample.finishedAt - sample.firstOutputTokenAt;
  const tpotUs = Math.round((streamDeltaMs * 1_000) / (sample.outputTokens - 1));
  await repo.performance.recordSample({ ...dims, ttftMs: sample.ttftMs, tpotUs, success });
};

export const createMeasurePerformanceStage = <Op extends UpstreamOperation>(
  options: MeasurePerformanceStageOptions<Op>,
) => gatewayOperationFacts<Op>().defineStage({
  name: options.name ?? `measure-performance:${options.operation}`,
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<Op>>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<Op>>(),
        usage: optional<Deferred<readonly UsageEntry[]>>(),
      },
    },
  },
  execute: async (facts, scope) => {
    const exchangesBefore = scope.services.dump?.http.exchanges.length ?? 0;
    const back = await scope.next(facts);
    const dump = scope.services.dump;
    const exchangeIndex = dump !== undefined && dump.http.exchanges.length > exchangesBefore
      ? dump.http.exchanges.length - 1
      : -1;

    const baseDims = {
      keyId: scope.services.auth.apiKey.id,
      model: facts.candidate.model.id,
      upstream: facts.candidate.upstream.id,
      operation: options.operation,
      runtimeLocation: scope.services.runtimeLocation,
    } as const;

    if (back.outcome.kind === 'error') {
      // Abort-first three-state rule: exclude aborted calls, exclude local
      // rejections, and record upstream scalar errors as zero-output failures.
      if (!scope.signal.aborted && back.outcome.error.source === 'upstream') {
        const finishedAt = performance.now();
        scope.detach(async worker => {
          await writePerformanceRecord(
            worker.services.gatewayRepo,
            { ...baseDims, hour: currentHour() },
            { failed: true, ttftMs: null, firstOutputTokenAt: null, outputTokens: 0, finishedAt },
          );
        });
      }
      return back;
    }

    if (back.outcome.kind === 'result') {
      const finishedAt = performance.now();
      scope.detach(async worker => {
        await writePerformanceRecord(
          worker.services.gatewayRepo,
          { ...baseDims, hour: currentHour() },
          { failed: false, ttftMs: null, firstOutputTokenAt: null, outputTokens: 0, finishedAt },
        );
      });
      return back;
    }

    const upstreamStartedAt = back.http?.startedAt ?? null;
    let usageEntriesPromise: Promise<readonly UsageEntry[]> | undefined;
    let wrappedUsage = back.usage;

    if (options.operation === 'chat' && back.usage !== undefined) {
      let resolveUsageEntries!: (entries: readonly UsageEntry[]) => void;
      let rejectUsageEntries!: (error: unknown) => void;
      usageEntriesPromise = new Promise<readonly UsageEntry[]>((resolve, reject) => {
        resolveUsageEntries = resolve;
        rejectUsageEntries = reject;
      });
      // Avoid premature unhandledRejection if the stream panics before
      // scheduling a detached worker that awaits usageEntriesPromise.
      void usageEntriesPromise.catch(() => undefined);

      wrappedUsage = scope.wrapDeferred(back.usage, async (innerUsage, producer) => {
        try {
          const entries = await producer.read(innerUsage);
          resolveUsageEntries(entries);
          return entries;
        } catch (error) {
          rejectUsageEntries(error);
          throw error;
        }
      });
    }

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      const observeTerminalComplete = options.createTerminalCompleteObserver?.() ?? options.isTerminalComplete;
      let firstOutputTokenAt: number | null = null;
      let ttftMs: number | null = null;
      let observedTerminalComplete = false;
      let observedInBandError = false;
      let observedStreamErr = false;
      let observedStreamErrBeforeAbort = false;
      let reachedNativeDone = false;
      let panicked = false;

      try {
        for await (const item of cursor) {
          if (!item.ok) {
            observedStreamErr = true;
            if (!producer.signal.aborted) {
              observedStreamErrBeforeAbort = true;
            }
            yield item;
            return;
          }

          if (firstOutputTokenAt === null && options.isFirstOutputToken?.(item.value)) {
            firstOutputTokenAt = performance.now();
            if (upstreamStartedAt !== null) {
              ttftMs = Math.round(firstOutputTokenAt - upstreamStartedAt);
              producer.services.dump?.setTtftMs(ttftMs);
            }
          }

          if (options.isInBandError?.(item.value)) {
            observedInBandError = true;
          } else if (observeTerminalComplete !== undefined) {
            const complete = observeTerminalComplete(item.value);
            if (options.createTerminalCompleteObserver !== undefined) {
              observedTerminalComplete = complete;
            } else if (complete) {
              observedTerminalComplete = true;
            }
            if (observedTerminalComplete && !observedInBandError && exchangeIndex >= 0) {
              producer.services.dump?.http.markComplete(exchangeIndex);
            }
          }

          yield item;
        }
        reachedNativeDone = true;
      } catch (panic) {
        panicked = true;
        throw panic;
      } finally {
        if (!panicked) {
          const finishedAt = performance.now();
          let decision: { readonly failed: boolean } | null = null;
          if (observedInBandError) {
            decision = { failed: true };
          } else if (observedStreamErrBeforeAbort) {
            decision = { failed: true };
          } else if (observedTerminalComplete || (reachedNativeDone && !observedStreamErr)) {
            decision = { failed: false };
          } else if (!producer.signal.aborted) {
            decision = { failed: true };
          }

          if (decision?.failed === false && exchangeIndex >= 0) {
            producer.services.dump?.http.markComplete(exchangeIndex);
          }

          if (decision !== null) {
            const snapshot = {
              failed: decision.failed,
              ttftMs,
              firstOutputTokenAt,
              finishedAt,
            };
            const pendingUsage = usageEntriesPromise;
            producer.detach(async worker => {
              let outputTokens = 0;
              if (pendingUsage !== undefined) {
                const entries = await pendingUsage;
                outputTokens = entries.reduce((sum, entry) => sum + (entry.billableUsage?.output ?? 0), 0);
              }
              await writePerformanceRecord(
                worker.services.gatewayRepo,
                { ...baseDims, hour: currentHour() },
                { ...snapshot, outputTokens },
              );
            });
          }
        }
      }
    });

    return {
      ...back,
      outcome: { kind: 'stream', stream },
      ...(wrappedUsage !== undefined ? { usage: wrappedUsage } : {}),
    };
  },
});
