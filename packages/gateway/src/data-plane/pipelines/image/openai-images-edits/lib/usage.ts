import type { TokenUsage } from '../../../../../repo/types.ts';
import { asJsonObject } from '../../../../../shared/json-helpers.ts';
import { tokenUsage, tokenUsageMeasurement } from '../../../common/lib/usage-normalization.ts';
import type { ExtractedUsage } from '../../../common/stages/compute-usage.ts';
import { finiteJsonNumberValue } from '@floway-dev/protocols/common';
import type { OpenAIImagesStreamItem } from '@floway-dev/protocols/openai-images';

const splitModalityCounts = (
  textUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  imageUsageKey: Exclude<keyof TokenUsage, 'tier'>,
  total: number | undefined,
  details: unknown,
): TokenUsage | null => {
  if (total === undefined) return {};
  if (details === undefined) return { [textUsageKey]: total };
  const record = asJsonObject(details);
  if (!record) return null;
  const text = record.text_tokens === undefined ? undefined : finiteJsonNumberValue(record.text_tokens);
  const image = record.image_tokens === undefined ? undefined : finiteJsonNumberValue(record.image_tokens);
  if (record.text_tokens !== undefined && text === undefined) return null;
  if (record.image_tokens !== undefined && image === undefined) return null;
  if (text === undefined && image === undefined) return { [textUsageKey]: total };
  return { [textUsageKey]: text ?? 0, [imageUsageKey]: image ?? 0 };
};

export const extractOpenAIImagesTokenUsage = (body: unknown): TokenUsage | null => {
  const root = asJsonObject(body);
  if (!root) return null;
  const usage = asJsonObject(root.usage);
  if (!usage) return null;

  const inputTotal = usage.input_tokens === undefined ? undefined : finiteJsonNumberValue(usage.input_tokens);
  const outputTotal = usage.output_tokens === undefined ? undefined : finiteJsonNumberValue(usage.output_tokens);
  if (usage.input_tokens !== undefined && inputTotal === undefined) return null;
  if (usage.output_tokens !== undefined && outputTotal === undefined) return null;
  if (inputTotal === undefined && outputTotal === undefined) return null;

  const input = splitModalityCounts('input', 'input_image', inputTotal, usage.input_tokens_details);
  if (input === null) return null;
  const output = splitModalityCounts('output', 'output_image', outputTotal, usage.output_tokens_details);
  if (output === null) return null;

  return tokenUsage({ ...input, ...output });
};

export const extractOpenAIImagesUsage = (body: unknown): ExtractedUsage => {
  const usage = extractOpenAIImagesTokenUsage(body);
  if (usage === null) return null;
  return {
    billableUsage: null,
    measurement: tokenUsageMeasurement(usage),
  };
};

export const isOpenAIImagesCompletedEvent = (item: OpenAIImagesStreamItem): boolean =>
  typeof item.data.type === 'string' && item.data.type.endsWith('.completed');
