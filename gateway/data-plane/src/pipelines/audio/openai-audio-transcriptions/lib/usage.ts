import {
  requestOnlyUsageMeasurement,
  type UsageMeasurement,
} from '../../../../shared/metering/usage.ts';
import {
  requestOnlyUsageEntry,
  type MeteringUsageOptions,
} from '../../../common/index.ts';
import type { UsageQuantities } from '@floway-dev/gateway-contracts';
import {
  isJsonObject,
  isRawNumber,
  readFiniteJsonNumber,
  readSafeJsonInteger,
} from '@floway-dev/json-shared';
import { getHeader } from '@floway-dev/pipeline';
import { parseDecimalString } from '@floway-dev/pricing';
import { isJsonMediaType } from '@floway-dev/protocols/common';
import { isOpenAIAudioTranscriptionDoneEvent } from '@floway-dev/protocols/openai-audio';

// OpenAI transcription responses discriminate usage by `type`. Token-based
// models split input_token_details into text and audio metrics; without that
// optional split, the aggregate stays on the general input metric. Duration-
// based usage exposes seconds, while Whisper verbose JSON reports the same
// quantity as a top-level `duration`. Unknown breakdowns record the request
// only, while malformed fields under a known discriminator remain observable.
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L36378-L36562
const audioDurationMeasurement = (seconds: unknown, label: string): UsageMeasurement => {
  const numeric = readFiniteJsonNumber(seconds);
  if (numeric === undefined || numeric < 0) {
    throw new Error(`Audio transcription ${label} must be a finite non-negative number`);
  }
  const decimalText = isRawNumber(seconds) ? seconds.rawJSON : String(numeric);
  return {
    quantities: { input_audio_seconds: parseDecimalString(decimalText) },
  };
};

const requireNonNegativeAudioTokenCount = (value: unknown, field: string): number => {
  const parsed = readSafeJsonInteger(value);
  if (parsed === undefined || parsed < 0) {
    throw new Error(`Audio transcription token usage.${field} must be a non-negative safe integer`);
  }
  return parsed;
};

export const openaiAudioTranscriptionUsageMeasurement = (body: unknown): UsageMeasurement => {
  if (!isJsonObject(body)) return requestOnlyUsageMeasurement();
  if (!Object.hasOwn(body, 'usage')) {
    if (!Object.hasOwn(body, 'duration')) return requestOnlyUsageMeasurement();
    return audioDurationMeasurement(body.duration, 'duration');
  }
  const usage = body.usage;
  if (!isJsonObject(usage)) {
    throw new Error('Audio transcription usage must be an object');
  }

  if (usage.type === 'duration') {
    return audioDurationMeasurement(usage.seconds, 'duration usage.seconds');
  }

  if (usage.type !== 'tokens') return requestOnlyUsageMeasurement();
  const inputTokens = requireNonNegativeAudioTokenCount(usage.input_tokens, 'input_tokens');
  const outputTokens = requireNonNegativeAudioTokenCount(usage.output_tokens, 'output_tokens');
  const totalTokens = requireNonNegativeAudioTokenCount(usage.total_tokens, 'total_tokens');
  if (totalTokens !== inputTokens + outputTokens) {
    throw new Error('Audio transcription token usage.total_tokens must equal input_tokens plus output_tokens');
  }

  let inputQuantities: UsageQuantities = { input_tokens: parseDecimalString(String(inputTokens)) };
  if (usage.input_token_details !== undefined) {
    if (!isJsonObject(usage.input_token_details)) {
      throw new Error('Audio transcription token usage.input_token_details must be an object');
    }
    const details = usage.input_token_details;
    const textTokens = details.text_tokens === undefined
      ? undefined
      : requireNonNegativeAudioTokenCount(details.text_tokens, 'input_token_details.text_tokens');
    const audioTokens = details.audio_tokens === undefined
      ? undefined
      : requireNonNegativeAudioTokenCount(details.audio_tokens, 'input_token_details.audio_tokens');
    if ((textTokens ?? 0) + (audioTokens ?? 0) > inputTokens) {
      throw new Error('Audio transcription token usage.input_token_details must not exceed input_tokens');
    }
    inputQuantities = {
      input_tokens: parseDecimalString(String(inputTokens - (audioTokens ?? 0))),
      ...(audioTokens === undefined ? {} : { input_audio_tokens: parseDecimalString(String(audioTokens)) }),
    };
  }
  return {
    quantities: {
      ...inputQuantities,
      output_tokens: parseDecimalString(String(outputTokens)),
    },
  };
};

const measureOpenAIAudioTranscriptionUsage = (value: unknown, sourceApi: string): UsageMeasurement => {
  try {
    return openaiAudioTranscriptionUsageMeasurement(value);
  } catch (error) {
    console.warn(
      `audio-transcription: invalid usage in 2xx upstream response for ${sourceApi}; usage row will be request-only`,
      error instanceof Error ? error.message : String(error),
    );
    return requestOnlyUsageMeasurement();
  }
};

const SOURCE_API = '/audio/transcriptions';

export const openaiAudioTranscriptionsUsageOptions: MeteringUsageOptions<'openaiAudioTranscriptions'> = {
  extractFromError: (error, ctx) => (
    error.kind === 'transport' && ctx.head !== null && ctx.head.status >= 200 && ctx.head.status < 300
      ? [requestOnlyUsageEntry(ctx.identity)]
      : []
  ),
  extractFromResult: (body, ctx) => {
    const contentType = getHeader(ctx.head.headers, 'content-type');
    if (!isJsonMediaType(contentType)) {
      return [requestOnlyUsageEntry(ctx.identity)];
    }
    if (body.kind !== 'json') {
      console.warn(
        `audio-transcription: failed to parse 2xx upstream body for ${SOURCE_API}; usage row will be request-only`,
        `expected JSON body, received ${body.kind}`,
      );
      return [requestOnlyUsageEntry(ctx.identity)];
    }
    return [{ identity: ctx.identity, ...measureOpenAIAudioTranscriptionUsage(body.value, SOURCE_API) }];
  },
  createStreamAccumulator: ctx => {
    let measurement: UsageMeasurement | null = null;
    return {
      observe: item => {
        if (isOpenAIAudioTranscriptionDoneEvent(item.event)) {
          measurement = measureOpenAIAudioTranscriptionUsage(item.event, SOURCE_API);
        }
      },
      finish: ({ completedNormally, aborted, panicked }) => {
        if (measurement !== null) {
          return [{ identity: ctx.identity, ...measurement }];
        }
        if (completedNormally || (!aborted && !panicked)) {
          return [requestOnlyUsageEntry(ctx.identity)];
        }
        return [];
      },
    };
  },
};
