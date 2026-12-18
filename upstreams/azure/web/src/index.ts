import azureIconUrl from './assets/azure-color.svg?no-inline';
import { AzureConfig } from './config-section';
import type { AzureDashboardUpstreamRecord } from '@floway-dev/upstream-azure-control-plane';
import { defineUpstreamWebRegistration, trimApiKeyConfig, withApiKeyField } from '@floway-dev/upstream-web';

export const azureWebRegistration = defineUpstreamWebRegistration<AzureDashboardUpstreamRecord>()({
  kind: 'azure',
  catalogMode: 'local-manual',
  defaultName: 'Azure AI',
  displayName: 'Azure',
  icon: { kind: 'svg', url: azureIconUrl, maskSize: '85% 85%' },
  decisionTarget: { mode: 'fixed', target: { protocol: 'typesafe-systemone' } },
  upstreamIdField: {
    labelKey: 'upstreamVendors.azure.modelsEditor.deployment',
    placeholderKey: 'upstreamVendors.azure.modelsEditor.deploymentPlaceholder',
  },
  formatSummary: record => record.config.endpoint,
  cloneForCopy: (source, base) => ({
    ...base,
    kind: 'azure',
    config: structuredClone(source.config),
    manual_models: structuredClone(source.manual_models),
    state: null,
  }),
  prepareFormConfig: record => withApiKeyField(record.config),
  normalizeSubmitConfig: trimApiKeyConfig,
  ConfigSection: AzureConfig,
});
