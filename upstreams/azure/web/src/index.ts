import { AzureConfig } from './config-section';
import { azureWebMeta } from './meta';
import type { AzureDashboardUpstreamRecord } from '@floway-dev/upstream-azure-control-plane';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const azureWebRegistration = defineUpstreamWebRegistration<AzureDashboardUpstreamRecord>()({
  ...azureWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Azure',
  ConfigSection: AzureConfig,
});
