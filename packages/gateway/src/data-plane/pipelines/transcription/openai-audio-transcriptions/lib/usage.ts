import type { UsageQuantities } from '../../../../../repo/types.ts';
import { requestOnlyUsageMeasurement, tokenUsage, type UsageMeasurement } from '../../../common/lib/usage.ts';
import { finiteJsonNumberValue, isJsonObject, parseDecimalString } from '@floway-dev/protocols/common';

// OpenAI transcription responses discriminate usage by `type`. Token-based
// models split input_token_details into text and audio metrics; without that
// optional split, the aggregate stays on the general input metric. Duration-
// based usage exposes seconds, while Whisper verbose JSON reports the same
// quantity as a top-level `duration`.
// https://github.com/openai/openai-openapi/blob/db3e53198a66732cfe161339ea63bf36fc0137ad/openapi.yaml#L36378-L36562
const audioDurationMeasurement = (seconds: unknown, label: string): UsageMeasurement => {
  const numeric = finiteJsonNumberValue(seconds);
  if (numeric === undefined || numeric < 0) {
    throw new Error(`Audio transcription ${label} must be a finite non-negative number`);
  }
  return {
    quantities: { input_audio_seconds: parseDecimalString(String(numeric)) },
    pricingFacts: {},
    dumpTokenUsage: null,
  };
};

const requireNonNegativeSafeInteger = (value: unknown, field: string): number => {
  const numeric = finiteJsonNumberValue(value);
  if (numeric === undefined || !Number.isSafeInteger(numeric) || numeric < 0) {
    throw new Error(`Audio transcription token usage.${field} must be a non-negative safe integer`);
  }
  return numeric;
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

  const inputTokens = requireNonNegativeSafeInteger(usage.input_tokens, 'input_tokens');
  const outputTokens = requireNonNegativeSafeInteger(usage.output_tokens, 'output_tokens');
  const totalTokens = requireNonNegativeSafeInteger(usage.total_tokens, 'total_tokens');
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
      : requireNonNegativeSafeInteger(details.text_tokens, 'input_token_details.text_tokens');
    const audioTokens = details.audio_tokens === undefined
      ? undefined
      : requireNonNegativeSafeInteger(details.audio_tokens, 'input_token_details.audio_tokens');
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
    pricingFacts: { inputTokens },
    dumpTokenUsage: tokenUsage({ input: inputTokens, output: outputTokens }),
  };
};

export const measureOpenAIAudioTranscriptionUsage = (
  value: unknown,
  warn: (message: string) => void,
): UsageMeasurement => {
  try {
    return openaiAudioTranscriptionUsageMeasurement(value);
  } catch (error) {
    warn(
      `audio-transcription: invalid usage in 2xx upstream response; usage row will be request-only: ${error instanceof Error ? error.message : String(error)}`,
    );
    return requestOnlyUsageMeasurement();
  }
};
