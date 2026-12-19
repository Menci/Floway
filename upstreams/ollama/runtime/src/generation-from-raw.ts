import type { OllamaRawModel } from './fetch-models.ts';
import type { GenerationModelInfo } from '@floway-dev/upstream';

// Across Ollama's thinking-capable families, only gpt-oss (harmony) renders
// `.ThinkLevel` literally in its chat template — every other family (qwen3,
// deepseek-r1, glm-4, …) reads a boolean `.Think` and ignores the effort
// string. We surface effort uniformly anyway: the gateway has no reliable
// per-family signal to discriminate without baking in a family allowlist that
// drifts as the catalog grows, and an honest `adaptive: true` would force
// operators of effort-respecting families to opt out of the standard preset.
// Operators who need stricter behavior can override `generation.reasoning` in
// the manual row.
export const generationFromOllamaRaw = (raw: OllamaRawModel): GenerationModelInfo | undefined => {
  const generation: GenerationModelInfo = {};

  if (raw.capabilities.has('vision')) {
    generation.modalities = { input: ['text', 'image'], output: ['text'] };
  }

  if (raw.capabilities.has('thinking')) {
    generation.reasoning = { effort: { supported: ['low', 'medium', 'high'], default: 'medium' } };
  }

  return Object.keys(generation).length > 0 ? generation : undefined;
};
