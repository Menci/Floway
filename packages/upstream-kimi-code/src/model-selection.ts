import { err, ok, type Result } from '@floway-dev/pipeline';
import { FAST_SERVICE_TIER, isFastServiceTier } from '@floway-dev/protocols/common';
import type { UpstreamModel } from '@floway-dev/upstream';

export interface KimiCodeUpstreamData {
  standardModelId?: string;
  fastModelId?: string;
}

export type KimiCodeLane = 'fast' | 'standard';

export interface KimiCodeModelSelection {
  readonly modelId: string;
  readonly lane: KimiCodeLane;
}

export const selectKimiCodeModel = (
  model: UpstreamModel,
  fast: boolean,
): KimiCodeModelSelection | undefined => {
  const lanes = model.upstreamData as KimiCodeUpstreamData;
  if (fast && lanes.fastModelId !== undefined) return { modelId: lanes.fastModelId, lane: 'fast' };
  return lanes.standardModelId === undefined ? undefined : { modelId: lanes.standardModelId, lane: 'standard' };
};

const fastModeRequiredMessage = (model: UpstreamModel, field: 'service_tier' | 'speed'): string =>
  `'${model.id}' is only available with fast mode selected; set \`${field}: "${field === 'speed' ? 'fast' : FAST_SERVICE_TIER}"\`.`;

export const selectKimiCodeOpenAIModel = (
  model: UpstreamModel,
  serviceTier: string | null | undefined,
): Result<KimiCodeModelSelection, string> => {
  const selection = selectKimiCodeModel(model, isFastServiceTier(serviceTier));
  return selection === undefined
    ? err(fastModeRequiredMessage(model, 'service_tier'))
    : ok(selection);
};

export const selectKimiCodeMessagesModel = (
  model: UpstreamModel,
  speed: unknown,
): Result<KimiCodeModelSelection, string> => {
  // Anthropic generally rejects fast requests on unsupported models, with a
  // documented exception. We reject them here; OpenAI permits a standard-speed
  // response carrying the selected tier.
  // https://platform.claude.com/docs/en/build-with-claude/fast-mode
  // https://developers.openai.com/api/docs/guides/priority-processing
  const selection = selectKimiCodeModel(model, speed === 'fast');
  if (speed === 'fast' && selection?.lane !== 'fast') {
    return err(`'${model.id}' does not support fast mode; omit \`speed\` or set \`speed: "standard"\`.`);
  }
  return selection === undefined
    ? err(fastModeRequiredMessage(model, 'speed'))
    : ok(selection);
};
