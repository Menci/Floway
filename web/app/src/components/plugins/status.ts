import type { TFunction } from '../../i18n/translation';
import type { WebPluginClientStatus } from '../../plugins/client-state';
import type { PluginRuntimeReport, PluginWebStatus } from '@floway-dev/gateway-plugins-shared';

export type DisplayedWebStatus = PluginWebStatus | 'failed';

export interface PluginIssueSummary {
  readonly tone: 'critical' | 'caution';
  readonly shortLabel: string;
  readonly title: string;
  readonly detail: string;
}

export const effectiveWebStatusFor = (
  plugin: PluginRuntimeReport,
  clientStatus: WebPluginClientStatus | undefined,
): DisplayedWebStatus => {
  if (clientStatus === 'failed' && (plugin.webStatus === 'compatible' || plugin.webStatus === 'warning')) {
    return 'failed';
  }
  return plugin.webStatus;
};

export const describePluginIssue = (
  plugin: PluginRuntimeReport,
  clientStatus: WebPluginClientStatus | undefined,
  t: TFunction,
): PluginIssueSummary | null => {
  if (!plugin.enabled) return null;

  if (plugin.serverStatus === 'incompatible') {
    return {
      tone: 'critical',
      shortLabel: t('plugins.issues.incompatible.short'),
      title: t('plugins.issues.incompatible.title'),
      detail: t('plugins.issues.incompatible.detail'),
    };
  }
  if (plugin.serverStatus === 'failed') {
    return {
      tone: 'critical',
      shortLabel: t('plugins.issues.failedToStart.short'),
      title: t('plugins.issues.failedToStart.title'),
      detail: t('plugins.issues.failedToStart.detail'),
    };
  }

  const displayedWebStatus = effectiveWebStatusFor(plugin, clientStatus);
  if (displayedWebStatus === 'incompatible' || displayedWebStatus === 'failed') {
    return {
      tone: 'caution',
      shortLabel: t('plugins.issues.uiUnavailable.short'),
      title: t('plugins.issues.uiUnavailable.title'),
      detail: t('plugins.issues.uiUnavailable.detail'),
    };
  }
  if (displayedWebStatus === 'warning') {
    return {
      tone: 'caution',
      shortLabel: t('plugins.issues.updateRecommended.short'),
      title: t('plugins.issues.updateRecommended.title'),
      detail: t('plugins.issues.updateRecommended.detail'),
    };
  }

  if (plugin.status === 'incompatible') {
    return {
      tone: 'critical',
      shortLabel: t('plugins.issues.incompatible.short'),
      title: t('plugins.issues.incompatible.title'),
      detail: t('plugins.issues.incompatible.detail'),
    };
  }
  if (plugin.status === 'partial') {
    return {
      tone: 'caution',
      shortLabel: t('plugins.issues.partial.short'),
      title: t('plugins.issues.partial.title'),
      detail: t('plugins.issues.partial.detail'),
    };
  }
  return null;
};

export const pluginProvidesText = (plugin: PluginRuntimeReport): string =>
  (plugin.manifest?.contributions.upstreams ?? []).map(upstream => upstream.displayName).join(', ');

export const pluginUsedBySummary = (plugin: PluginRuntimeReport, t: TFunction): string | null => {
  if (plugin.inUse.length === 0) return null;
  const names = plugin.inUse.map(ref => ref.upstreamName);
  return names.length <= 2
    ? names.join(', ')
    : t('plugins.list.usedBySummary', {
        first: names.slice(0, 2).join(', '),
        count: names.length - 2,
      });
};

export const sortPluginsByName = (plugins: readonly PluginRuntimeReport[]): PluginRuntimeReport[] =>
  [...plugins].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));

export const archiveUploadOptions = (bytes: ArrayBuffer) => ({
  headers: { 'Content-Type': 'application/octet-stream' },
  init: { body: bytes },
});
