import type { TokenUsage } from '../../../../../repo/types.ts';
import type { TelemetryModelIdentity } from '../../../../shared/telemetry/types.ts';
import { tokenUsage } from '../../../../shared/telemetry/usage.ts';
import {
  usageEntryFromTokenUsage,
  type MeteringUsageOptions,
  type StreamUsageAccumulator,
} from '../../../common/index.ts';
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
  if (!details || typeof details !== 'object') return null;
  const { text_tokens: text, image_tokens: image } = details as { text_tokens?: unknown; image_tokens?: unknown };
  if (text !== undefined && typeof text !== 'number') return null;
  if (image !== undefined && typeof image !== 'number') return null;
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
  if (!body || typeof body !== 'object') return null;
  const { usage } = body as { usage?: unknown };
  if (!usage || typeof usage !== 'object') return null;
  const {
    input_tokens: inputTotal,
    output_tokens: outputTotal,
    input_tokens_details: inputDetails,
    output_tokens_details: outputDetails,
  } = usage as ImagesUsageShape;

  if (inputTotal !== undefined && typeof inputTotal !== 'number') return null;
  if (outputTotal !== undefined && typeof outputTotal !== 'number') return null;
  if (inputTotal === undefined && outputTotal === undefined) return null;

  const input = splitModalityCounts('input', 'input_image', inputTotal, inputDetails);
  if (input === null) return null;
  const output = splitModalityCounts('output', 'output_image', outputTotal, outputDetails);
  if (output === null) return null;

  return tokenUsage({ ...input, ...output });
};

const createOpenAIImagesStreamUsageAccumulator = (
  ctx: { readonly identity: TelemetryModelIdentity },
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
    ctx: { readonly identity: TelemetryModelIdentity },
  ) => [
    usageEntryFromTokenUsage(ctx.identity, tokenUsageFromOpenAIImagesBody(result)),
  ],
  createStreamAccumulator: createOpenAIImagesStreamUsageAccumulator,
} satisfies MeteringUsageOptions<'openaiImagesGenerations'> & MeteringUsageOptions<'openaiImagesEdits'>;
