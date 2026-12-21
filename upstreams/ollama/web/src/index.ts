import { OllamaConfig } from './config-section';
import { ollamaWebMeta } from './meta';
import type { OllamaRecord } from './usage';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const ollamaWebRegistration = defineUpstreamWebRegistration<OllamaRecord>()({
  ...ollamaWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Ollama',
  ConfigSection: OllamaConfig,
});
