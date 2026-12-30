const PLUGIN_ID_SOURCE = '[a-z0-9][a-z0-9._-]{0,63}';
const PLUGIN_CONTRIBUTION_SLUG_SOURCE = '[a-z0-9][a-z0-9-]*';

export const PLUGIN_ID_PATTERN = new RegExp(`^${PLUGIN_ID_SOURCE}$`);
export const PLUGIN_CONTRIBUTION_SLUG_PATTERN = new RegExp(`^${PLUGIN_CONTRIBUTION_SLUG_SOURCE}$`);
const PLUGIN_NAMESPACED_CONTRIBUTION_ID_PATTERN = new RegExp(
  `^${PLUGIN_ID_SOURCE}:${PLUGIN_CONTRIBUTION_SLUG_SOURCE}$`,
);
export const PLUGIN_CONTRIBUTION_ID_PATTERN = new RegExp(
  `^(?:${PLUGIN_ID_SOURCE}:)?${PLUGIN_CONTRIBUTION_SLUG_SOURCE}$`,
);

export const formatNamespacedContributionId = (pluginId: string, slug: string): string =>
  `${pluginId}:${slug}`;

export const parseOwnedContributionSlug = (pluginId: string, contributionId: string): string | null => {
  const prefix = `${pluginId}:`;
  if (!contributionId.startsWith(prefix)) return null;
  const slug = contributionId.slice(prefix.length);
  return PLUGIN_CONTRIBUTION_SLUG_PATTERN.test(slug) ? slug : null;
};

export const isNamespacedContributionId = (contributionId: string): boolean =>
  PLUGIN_NAMESPACED_CONTRIBUTION_ID_PATTERN.test(contributionId);
