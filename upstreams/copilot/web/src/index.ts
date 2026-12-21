import { CopilotConfig } from './config-section';
import { copilotWebMeta } from './meta';
import type { CopilotRecord } from './quota';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const copilotWebRegistration = defineUpstreamWebRegistration<CopilotRecord>()({
  ...copilotWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Copilot',
  ConfigSection: CopilotConfig,
});
