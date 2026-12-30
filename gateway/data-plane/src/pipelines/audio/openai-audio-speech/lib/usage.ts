import {
  requestOnlyUsageMeasurement,
  type UsageMeasurement,
} from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import {
  isJsonObject,
  requireNonNegativeSafeJsonInteger,
} from '@floway-dev/json-shared';
import { parseDecimalString } from '@floway-dev/pricing';
import {
  isOpenAIAudioSpeechDoneEvent,
  type OpenAIAudioSpeechDoneEvent,
} from '@floway-dev/protocols/openai-audio';

const openaiAudioSpeechUsageMeasurement = (event: OpenAIAudioSpeechDoneEvent): UsageMeasurement => {
  if (event.usage === undefined || event.usage === null) {
    return requestOnlyUsageMeasurement();
  }
  const usage = event.usage;
  if (!isJsonObject(usage)) {
    throw new Error('Audio speech usage must be an object');
  }

  const inputTokens = requireNonNegativeSafeJsonInteger(usage.input_tokens, 'Audio speech token usage.input_tokens');
  const outputTokens = requireNonNegativeSafeJsonInteger(usage.output_tokens, 'Audio speech token usage.output_tokens');
  const totalTokens = requireNonNegativeSafeJsonInteger(usage.total_tokens, 'Audio speech token usage.total_tokens');
  if (totalTokens !== inputTokens + outputTokens) {
    throw new Error('Audio speech token usage.total_tokens must equal input_tokens plus output_tokens');
  }

  return {
    quantities: {
      input_tokens: parseDecimalString(String(inputTokens)),
      output_tokens: parseDecimalString(String(outputTokens)),
    },
  };
};

const measureOpenAIAudioSpeechUsage = (event: OpenAIAudioSpeechDoneEvent): UsageMeasurement => {
  try {
    return openaiAudioSpeechUsageMeasurement(event);
  } catch (error) {
    console.warn(
      'audio-speech: invalid usage in 2xx upstream SSE event for /audio/speech; usage row will be request-only',
      error instanceof Error ? error.message : String(error),
    );
    return requestOnlyUsageMeasurement();
  }
};

// SSE responses carry token usage on `speech.audio.done`; raw audio streams and
// streams without usage metadata settle as request-only entries whenever the
// attempt finishes without client abort or internal panic.
export const openaiAudioSpeechUsageOptions: MeteringUsageOptions<'openaiAudioSpeech'> = {
  extractFromError: (error, ctx) => (
    error.kind === 'transport' && ctx.head !== null && ctx.head.status >= 200 && ctx.head.status < 300
      ? [requestOnlyUsageEntry(ctx.identity)]
      : []
  ),
  createStreamAccumulator: ctx => {
    let measurement: UsageMeasurement | null = null;
    return {
      observe: item => {
        if (item.kind === 'sse' && isOpenAIAudioSpeechDoneEvent(item.event)) {
          measurement = measureOpenAIAudioSpeechUsage(item.event);
        }
      },
      finish: ({ aborted, panicked }) => {
        if (measurement !== null) {
          return [{ identity: ctx.identity, ...measurement }];
        }
        if (!aborted && !panicked) {
          return [requestOnlyUsageEntry(ctx.identity)];
        }
        return [];
      },
    };
  },
};
