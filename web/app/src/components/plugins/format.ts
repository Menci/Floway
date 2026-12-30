import type { TFunction } from '../../i18n/translation';
import type { WebPluginClientStatus } from '../../plugins/client-state';
import type { PluginRuntimeReport, PluginUsageRef } from '@floway-dev/gateway-plugins-shared';

type PluginIssueKind =
  | 'incompatible'
  | 'failedToStart'
  | 'uiUnavailable'
  | 'updateRecommended'
  | 'partial';

type PluginIssueTone = 'critical' | 'caution';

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
  if (plugin.serverStatus === 'not-provided' && displayedWebStatus === 'failed') {
    return 'failedToStart';
  }

  if (displayedWebStatus === 'incompatible' || displayedWebStatus === 'failed') {
    return 'uiUnavailable';
  }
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
) => {
  const kind = classifyPluginIssue(plugin, clientStatus);
  if (kind === null) return null;
  return {
    tone: toneForIssueKind(kind),
    shortLabel: t(`plugins.issues.${kind}.short`),
    title: t(`plugins.issues.${kind}.title`),
    detail: t(`plugins.issues.${kind}.detail`),
  };
};

export const pluginProvidesText = (plugin: PluginRuntimeReport): string =>
  [
    ...(plugin.manifest?.contributions.upstreams ?? []).map(upstream => upstream.displayName),
    ...(plugin.manifest?.contributions.customModelMetadata ?? []).map(provider => provider.displayName),
  ].join(', ');

export const isUpstreamPluginUsageRef = (ref: PluginUsageRef): boolean =>
  ref.contributionType === 'upstream' || ref.contributionType === 'customModelMetadata';

export const pluginUsageResourceKey = (ref: PluginUsageRef): string =>
  isUpstreamPluginUsageRef(ref) ? `upstream:${ref.resourceId}` : `${ref.contributionType}:${ref.resourceId}`;

// A single upstream can reference multiple contributions from the same plugin
// (for example, two customModelMetadata providers); collapse repeated resource
// entries for display and React keys while keeping raw `plugin.inUse` intact.
export const dedupePluginUsageRefs = (refs: readonly PluginUsageRef[]): readonly PluginUsageRef[] => {
  const seen = new Set<string>();
  const unique: PluginUsageRef[] = [];
  for (const ref of refs) {
    const key = pluginUsageResourceKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(ref);
  }
  return unique;
};
