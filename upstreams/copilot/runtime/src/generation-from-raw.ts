import type { CopilotRawModel } from './types.ts';
import type { GenerationModelInfo } from '@floway-dev/upstream';
import type { InputModality } from '@floway-dev/upstream-shared';

// Copilot's `/models` catalog omits audio input capabilities across all models
// (probed across the full 40-model enterprise catalog: only
// `capabilities.supports.vision` and image/PDF MIME types appear). Meanwhile
// Copilot's `/chat/completions` rejects `input_audio` outright ("type has to be
// either 'image_url' or 'text'") while `/responses` parses `input_audio` and
// enforces a per-model gate ("Audio input is not supported by this model.").
// Hardcode Responses models known to accept audio input by post-merge public id
// so internal metadata and Codex catalogs advertise audio accurately.
//
// Before adding another model here, inspect Copilot's live `/models` payload:
// once `/models` exposes how to detect audio input support, remove this set
// instead of extending it and derive audio input solely from `/models`.
// https://developers.openai.com/api/docs/models/gpt-6.3-astra
// https://github.com/openai/codex/blob/58a34cdec07973026e933ce8ee6d436df11d22b9/codex-rs/models-manager/models.json
const COPILOT_AUDIO_INPUT_MODELS: ReadonlySet<string> = new Set([
  'gpt-6.3-astra',
]);

export const generationFromCopilotRaw = (raw: CopilotRawModel): GenerationModelInfo | undefined => {
  const supports = raw.capabilities?.supports;
  const hasAudio = COPILOT_AUDIO_INPUT_MODELS.has(raw.id);
  if (!supports && !hasAudio) return undefined;

  const generation: GenerationModelInfo = {};

  const input: InputModality[] = ['text'];
  if (supports?.vision === true) input.push('image');
  if (hasAudio) input.push('audio');
  if (input.length > 1) {
    generation.modalities = { input, output: ['text'] };
  }

  const reasoning: NonNullable<GenerationModelInfo['reasoning']> = {};
  const rawEfforts = supports?.reasoning_effort;
  const hasNoneEffort = rawEfforts?.includes('none') === true;
  const efforts = rawEfforts?.filter(effort => effort !== 'none');
  if (efforts && efforts.length > 0) {
    const def = efforts.includes('medium') ? 'medium' : efforts[0];
    reasoning.effort = { supported: efforts, default: def };
  }
  const minBudget = supports?.min_thinking_budget;
  const maxBudget = supports?.max_thinking_budget;
  if (minBudget !== undefined || maxBudget !== undefined) {
    reasoning.budget_tokens = {
      ...(minBudget !== undefined ? { min: minBudget } : {}),
      ...(maxBudget !== undefined ? { max: maxBudget } : {}),
    };
  }
  if (supports?.adaptive_thinking === true) {
    reasoning.adaptive = true;
  }

  if (Object.keys(reasoning).length > 0) {
    // Effort-only OpenAI models include "none" in `reasoning_effort` when
    // reasoning can be disabled; budget/adaptive models run through Copilot's
    // Messages surface where disabling omits the `thinking` block.
    // https://github.com/microsoft/vscode-copilot-chat/blob/5863f5a7088958050792b5dccbe8b46c6e13eccc/src/platform/endpoint/node/messagesApi.ts#L144-L168
    if (hasNoneEffort || reasoning.budget_tokens !== undefined || reasoning.adaptive === true) {
      reasoning.can_disable = true;
    }
    generation.reasoning = reasoning;
  }

  return Object.keys(generation).length > 0 ? generation : undefined;
};
