import { ServerRegular } from '@fluentui/react-icons';

import { CustomApiPaths, CustomConfig, PATH_OVERRIDE_OPTIONS } from './config-section';
import { CustomIngressHeaderRules } from './ingress-header-rules';
import { refineCustomIngressHeaderRules } from './ingress-header-rules-validation';
import type { CustomDashboardUpstreamRecord } from '@floway-dev/upstream-custom-control-plane';
import { defineUpstreamWebPlugin, trimApiKeyConfig, withApiKeyField, withRegisteredKey } from '@floway-dev/upstream-web';

export { CustomApiPaths, CustomConfig, CustomIngressHeaderRules, PATH_OVERRIDE_OPTIONS, refineCustomIngressHeaderRules };

export const customWebPlugin = defineUpstreamWebPlugin<CustomDashboardUpstreamRecord>()({
  kind: 'custom',
  defaultName: 'Custom upstream',
  displayName: 'Custom',
  icon: { kind: 'component', Component: ServerRegular },
  supportsExternalWebSearch: true,
  supportedModelKinds: ['chat', 'embedding', 'image', 'transcription', 'rerank', 'decision'],
  supportsRerank: true,
  supportsDecisionTarget: true,
  formatSummary: record => record.config.baseUrl,
  canFetchModelCatalog: config => Boolean(config.baseUrl) && config.modelsFetch.enabled,
  autoFetchEnabled: config => config.modelsFetch.enabled,
  manualOverridesShadowAuto: config => config.modelsFetch.enabled,
  cloneForCopy: (source, base) => ({
    ...base,
    kind: 'custom',
    config: structuredClone(source.config),
    manual_models: structuredClone(source.manual_models),
    state: null,
  }),
  prepareFormConfig: record => ({
    ...withApiKeyField(record.config),
    // The override fields register the whole map, so the edited value
    // carries every listed path whether or not the stored config does.
    // Seeding the blanks keeps the saved state and the edited state the
    // same shape; normalizeSubmitConfig drops the map again when all of it is
    // blank, and a stored path the form does not list survives the merge.
    pathOverrides: { ...Object.fromEntries(PATH_OVERRIDE_OPTIONS.map(({ path }) => [path, ''])), ...record.config.pathOverrides },
    ingressHeadersRules: [
      ...structuredClone(record.config.ingressHeadersRules),
      { key: '', value: null },
    ],
    modelsFetch: {
      ...withRegisteredKey('endpoint', structuredClone(record.config.modelsFetch)),
      authStyle: record.config.modelsFetch.authStyle,
    },
  }),
  normalizeSubmitConfig: config => {
    const next = trimApiKeyConfig(config);
    next.ingressHeadersRules = next.ingressHeadersRules.flatMap(rule => {
      const key = rule.key.trim().toLowerCase();
      return key === '' ? [] : [{ key, value: rule.value }];
    });
    if (next.pathOverrides && typeof next.pathOverrides === 'object') {
      const entries = Object.entries(next.pathOverrides)
        .map(([key, value]) => [key, typeof value === 'string' ? value.trim() : ''] as const)
        .filter(([, value]) => value.length > 0);
      if (entries.length) next.pathOverrides = Object.fromEntries(entries);
      else delete next.pathOverrides;
    }
    return next;
  },
  validateForm: (values, _mode, ctx) => {
    refineCustomIngressHeaderRules(values.config.ingressHeadersRules, ctx);
  },
  ConfigSection: CustomConfig,
  ApiPathsSection: CustomApiPaths,
});
