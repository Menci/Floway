import type { ModelCandidate } from '../../../../models/resolution.ts';
import { gatewayOperationFacts, type UsageEntry } from '../../../common/facts.ts';
import { parseJsonBytes } from '../../../common/lib/body-reader.ts';
import {
  requestOnlyUsageMeasurement,
  telemetryModelIdentity,
  type UsageMeasurement,
} from '../../../common/lib/usage.ts';
import { measureOpenAIAudioTranscriptionUsage } from '../lib/usage.ts';
import { getHeader, type HttpResponseFact } from '@floway-dev/http';
import { optional, required, type Deferred } from '@floway-dev/pipeline';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';
import type { UpstreamOutcome } from '@floway-dev/upstream';

export const openaiAudioTranscriptionsComputeUsageStage = gatewayOperationFacts<'openaiAudioTranscriptions'>().defineStage({
  name: 'openai-audio-transcriptions:compute-usage',
  through: {
    request: {
      needs: {
        candidate: required<ModelCandidate>(),
      },
    },
    response: {
      needs: {
        http: required<HttpResponseFact | null>(),
        outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
        usageModelKey: optional<string>(),
      },
      provides: {
        outcome: required<UpstreamOutcome<'openaiAudioTranscriptions'>>(),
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
      let measurement = requestOnlyUsageMeasurement();
      const contentType = back.http !== null ? getHeader(back.http.headers, 'content-type') : undefined;
      if (isJsonMediaType(contentType)) {
        const parsed = parseJsonBytes(back.outcome.value);
        if (!parsed.ok) {
          scope.log.warn(`audio-transcription: failed to parse 2xx upstream body; usage row will be request-only: ${parsed.message}`);
        } else {
          measurement = measureOpenAIAudioTranscriptionUsage(parsed.value, msg => scope.log.warn(msg));
        }
      }
      const usage = scope.createDeferred<readonly UsageEntry[]>(async () => [{
        modelIdentity,
        billableUsage: null,
        measurement,
      }]);
      return { ...rest, usage };
    }

    let settled = false;
    let resolveEntries!: (entries: readonly UsageEntry[]) => void;
    let rejectEntries!: (error: unknown) => void;
    const entriesPromise = new Promise<readonly UsageEntry[]>((resolve, reject) => {
      resolveEntries = resolve;
      rejectEntries = reject;
    });
    void entriesPromise.catch(() => undefined);
    const settle = (entries: readonly UsageEntry[]): void => {
      if (settled) return;
      settled = true;
      resolveEntries(entries);
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      rejectEntries(error);
    };

    const stream = scope.wrapStream(back.outcome.stream, async function* (inner, producer) {
      const cursor = producer.read(inner);
      let observedMeasurement: UsageMeasurement | null = null;
      let observedDone = false;
      let observedErr = false;
      let reachedNativeDone = false;
      let panicked = false;

      try {
        for await (const item of cursor) {
          if (!item.ok) {
            observedErr = true;
            yield item;
            return;
          }
          if (isOpenAIAudioTranscriptionDoneEvent(item.value.data)) {
            observedDone = true;
            observedMeasurement = measureOpenAIAudioTranscriptionUsage(item.value.data, msg => producer.log.warn(msg));
          }
          yield item;
        }
        reachedNativeDone = true;
      } catch (panic) {
        panicked = true;
        fail(panic);
        throw panic;
      } finally {
        if (!panicked) {
          if (observedMeasurement !== null) {
            settle([{
              modelIdentity,
              billableUsage: null,
              measurement: observedMeasurement,
            }]);
          } else if (observedDone || (reachedNativeDone && !observedErr)) {
            settle([{
              modelIdentity,
              billableUsage: null,
              measurement: requestOnlyUsageMeasurement(),
            }]);
          } else {
            settle([]);
          }
        }
      }
    });

    const usage = scope.createDeferred<readonly UsageEntry[]>(async () => await entriesPromise);
    return {
      ...rest,
      outcome: { kind: 'stream', stream },
      usage,
    };
  },
});
