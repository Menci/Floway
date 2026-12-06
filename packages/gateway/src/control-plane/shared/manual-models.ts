import type { UpstreamModelConfig } from '@floway-dev/upstream';
import { validateAzureManualModels } from '@floway-dev/upstream-azure';
import { validateCustomManualModels } from '@floway-dev/upstream-custom';
import { validateOllamaManualModels } from '@floway-dev/upstream-ollama';
import { validateVertexManualModels } from '@floway-dev/upstream-vertex';

export type ManualModelsUpstreamKind = 'custom' | 'azure' | 'vertex' | 'ollama';

export const validateManualModels = (kind: ManualModelsUpstreamKind, raw: unknown): UpstreamModelConfig[] => {
  switch (kind) {
  case 'azure': return validateAzureManualModels(raw);
  case 'vertex': return validateVertexManualModels(raw);
  case 'custom': return validateCustomManualModels(raw);
  case 'ollama': return validateOllamaManualModels(raw);
  }
};
