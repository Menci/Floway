import { tokenUsage } from '../../../../shared/metering/usage.ts';
import {
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
  type StreamUsageAccumulator,
} from '../../../common/index.ts';
import type { MeteredModelIdentity, TokenUsage } from '@floway-dev/gateway-contracts';
import { isJsonObject, readFiniteJsonNumber } from '@floway-dev/json-shared';
import {
  isOpenAIImagesCompletedEvent,
  type OpenAIImagesStreamItem,
} from '@floway-dev/protocols/openai-images';

interface ImagesUsageShape {
  input_tokens?: unknown;
  output_tokens?: unknown;
  input_tokens_details?: unknown;
  output_tokens_details?: unknown;
}

const splitModalityCounts = (
  textUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  imageUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  total: number | undefined,
  details: unknown,
): TokenUsage | null => {
  if (total === undefined) return {};
  if (details === undefined) return { [textUsageKey]: total };
  if (!isJsonObject(details)) return null;
  const rawText = details.text_tokens;
  const rawImage = details.image_tokens;
  const text = rawText === undefined ? undefined : readFiniteJsonNumber(rawText);
  const image = rawImage === undefined ? undefined : readFiniteJsonNumber(rawImage);
  if (rawText !== undefined && text === undefined) return null;
  if (rawImage !== undefined && image === undefined) return null;
  // A details object that carries neither split is as good as absent.
  if (text === undefined && image === undefined) return { [textUsageKey]: total };
  return { [textUsageKey]: text ?? 0, [imageUsageKey]: image ?? 0 };
};

// OpenAI Images responses report usage as
// `{input_tokens, output_tokens, total_tokens, input_tokens_details, output_tokens_details}`,
// where the details objects split each total into `text_tokens` and
// `image_tokens`. We map that split onto the billing metrics: bare
// input/output for the text modality, input_image/output_image for the image
// modality. The details splits are disjoint and sum to their respective total.
//
// When a details object is missing but its total is present, the whole total is
// charged on the bare metric rather than inventing a split. A present field
// that is a non-number is treated as a malformed upstream payload (return
// null) rather than silently coerced.
const tokenUsageFromOpenAIImagesBody = (body: unknown): TokenUsage | null => {
  if (!isJsonObject(body)) return null;
  const { usage } = body;
  if (!isJsonObject(usage)) return null;
  const {
    input_tokens: rawInputTotal,
    output_tokens: rawOutputTotal,
    input_tokens_details: inputDetails,
    output_tokens_details: outputDetails,
  } = usage as ImagesUsageShape;

  const inputTotal = rawInputTotal === undefined ? undefined : readFiniteJsonNumber(rawInputTotal);
  const outputTotal = rawOutputTotal === undefined ? undefined : readFiniteJsonNumber(rawOutputTotal);
  if (rawInputTotal !== undefined && inputTotal === undefined) return null;
  if (rawOutputTotal !== undefined && outputTotal === undefined) return null;
  if (inputTotal === undefined && outputTotal === undefined) return null;

  const input = splitModalityCounts('input', 'input_image', inputTotal, inputDetails);
  if (input === null) return null;
  const output = splitModalityCounts('output', 'output_image', outputTotal, outputDetails);
  if (output === null) return null;

  return tokenUsage({ ...input, ...output });
};

const createOpenAIImagesStreamUsageAccumulator = (
  ctx: { readonly identity: MeteredModelIdentity },
): StreamUsageAccumulator<OpenAIImagesStreamItem> => {
  let sawCompleted = false;
  let completedUsage: TokenUsage | null = null;
  return {
    observe: item => {
      if (isOpenAIImagesCompletedEvent(item.event)) {
        sawCompleted = true;
        completedUsage = tokenUsageFromOpenAIImagesBody(item.event);
      }
    },
    finish: () => (
      sawCompleted
        ? [usageEntryFromTokenUsage(ctx.identity, completedUsage)]
        : []
    ),
  };
};

export const openaiImagesUsageOptions = {
  extractFromResult: (
    result: unknown,
    ctx: { readonly identity: MeteredModelIdentity },
  ) => [
    usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
  ],
  createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
} satisfies MeteringUsageOptions<'openaiImagesGenerations'> & MeteringUsageOptions<'openaiImagesEdits'>;
