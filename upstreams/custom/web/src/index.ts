import { CustomApiPaths, CustomConfig } from './config-section';
import { customWebMeta } from './meta';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import { defineUpstreamWebRegistration } from '@floway-dev/upstream-web';

export const customWebRegistration = defineUpstreamWebRegistration<CustomDashboardUpstreamRecord>()({
  ...customWebMeta,
  // Stated literally alongside the spread because tools/plugin-sdk scans src/index.ts statically for displayName.
  displayName: 'Custom',
  ConfigSection: CustomConfig,
  ApiPathsSection: CustomApiPaths,
});
