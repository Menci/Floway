import type { KimiCodeRecord } from './account';
import { KimiCodeConfig } from './config-section';
import { kimiCodeWebMeta } from './meta';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const kimiCodeWebRegistration = defineUpstreamWebRegistration<KimiCodeRecord>()({
  ...kimiCodeWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Kimi Code',
  ConfigSection: KimiCodeConfig,
});
