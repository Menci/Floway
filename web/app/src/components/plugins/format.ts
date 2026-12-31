import type { TFunction } from '../../i18n/translation';
import type { WebPluginClientStatus } from '../../plugins/client-state';
import {
  resolvePluginLocalizedText,
  type PluginRuntimeReport,
  type PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

type PluginIssueKind = 'incompatible' | 'failedToStart' | 'uiUnavailable' | 'updateRecommended' | 'partial';
export type PluginIssueTone = 'critical' | 'caution';

export interface PluginIssueDescription {
  readonly tone: PluginIssueTone;
  readonly shortLabel: string;
  readonly title: string;
  readonly detail: string;
}

const classifyPluginIssue = (
  plugin: PluginRuntimeReport,
  clientStatus: WebPluginClientStatus | undefined,
): PluginIssueKind | null => {
  if (!plugin.enabled) return null;
  if (plugin.serverStatus === 'incompatible') return 'incompatible';
  if (plugin.serverStatus === 'failed') return 'failedToStart';

  const displayedWebStatus =
    clientStatus === 'failed' && (plugin.webStatus === 'compatible' || plugin.webStatus === 'warning')
      ? 'failed'
      : plugin.webStatus;

  // Check overall incompatibility (including web-only incompatible plugins
  // where serverStatus is 'not-provided') before uiUnavailable, which assumes
  // a running server side ('active' or 'standby').
  if (plugin.status === 'incompatible') return 'incompatible';
  if (plugin.serverStatus === 'not-provided' && displayedWebStatus === 'failed') return 'failedToStart';
  if (displayedWebStatus === 'incompatible' || displayedWebStatus === 'failed') return 'uiUnavailable';
  if (displayedWebStatus === 'warning') return 'updateRecommended';
  if (plugin.status === 'partial') return 'partial';
  return null;
};

const toneForIssueKind = (kind: PluginIssueKind): PluginIssueTone =>
  kind === 'incompatible' || kind === 'failedToStart' ? 'critical' : 'caution';

export const pluginIssueTone = (
  plugin: PluginRuntimeReport,
  clientStatus: WebPluginClientStatus | undefined,
): PluginIssueTone | null => {
  const kind = classifyPluginIssue(plugin, clientStatus);
  return kind === null ? null : toneForIssueKind(kind);
};

export const describePluginIssue = (
  plugin: PluginRuntimeReport,
  clientStatus: WebPluginClientStatus | undefined,
  t: TFunction,
): PluginIssueDescription | null => {
  const kind = classifyPluginIssue(plugin, clientStatus);
  if (kind === null) return null;
  return {
    tone: toneForIssueKind(kind),
    shortLabel: t(`plugins.issues.${kind}.short`),
    title: t(`plugins.issues.${kind}.title`),
    detail: t(`plugins.issues.${kind}.detail`),
  };
};

export const pluginDisplayName = (plugin: PluginRuntimeReport, language: string): string =>
  plugin.manifest !== null
    ? resolvePluginLocalizedText(plugin.manifest.name, language)
    : plugin.name;

export const pluginDescription = (plugin: PluginRuntimeReport, language: string): string =>
  plugin.manifest?.description !== undefined
    ? resolvePluginLocalizedText(plugin.manifest.description, language)
    : '';

export const pluginProvidesText = (
  plugin: PluginRuntimeReport,
  language: string,
  t: TFunction,
): string =>
  [
    ...(plugin.manifest?.contributions.upstreams ?? []).map(upstream =>
      resolvePluginLocalizedText(upstream.displayName, language)),
    ...(plugin.manifest?.contributions.customModelMetadata !== undefined
      ? [t('plugins.provides.customModelMetadata')]
      : []),
  ].join(', ');

export const sortPluginsByDisplayName = (
  plugins: readonly PluginRuntimeReport[],
  language: string,
): PluginRuntimeReport[] =>
  [...plugins].sort(
    (a, b) =>
      pluginDisplayName(a, language).localeCompare(pluginDisplayName(b, language), language)
      || a.id.localeCompare(b.id),
  );

export interface PluginUsageDisplayItem {
  readonly key: string;
  readonly isUpstream: boolean;
  readonly ref: PluginUsageRef;
}

const isUpstreamPluginUsageRef = (ref: PluginUsageRef): boolean =>
  ref.contributionType === 'upstream' || ref.contributionType === 'customModelMetadata';

// `plugin.inUse` records one entry per contribution, so a single upstream can
// appear multiple times; dedupe by resource here for UI display and React keys.
export const dedupePluginUsageRefs = (refs: readonly PluginUsageRef[]): readonly PluginUsageDisplayItem[] => {
  const seen = new Set<string>();
  const unique: PluginUsageDisplayItem[] = [];
  for (const ref of refs) {
    const isUpstream = isUpstreamPluginUsageRef(ref);
    const key = isUpstream ? `upstream:${ref.resourceId}` : `${ref.contributionType}:${ref.resourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push({ key, isUpstream, ref });
  }
  return unique;
};

export const pluginUsedBySummary = (
  uniqueUsage: readonly PluginUsageDisplayItem[],
  t: TFunction,
): string | null => {
  if (uniqueUsage.length === 0) return null;
  const names = uniqueUsage.map(item => item.ref.resourceName);
  return names.length <= 2
    ? names.join(', ')
    : t('plugins.list.usedBySummary', { first: names.slice(0, 2).join(', '), count: names.length - 2 });
};
