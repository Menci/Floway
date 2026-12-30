// Plugins always adapt to the host; the host may freely break plugin
// compatibility without backwards-compatibility shims. `HOST_CONTRACT_EPOCH`
// marks intentional contract breaks, and per-symbol hashes surface drift.

import { z } from 'zod';

import { pluginArchivePathSchema } from './archive-path.ts';
import {
  parseOwnedContributionSlug,
  parsePluginLocalizedText,
  PLUGIN_CONTRIBUTION_ID_PATTERN,
  PLUGIN_CONTRIBUTION_SLUG_PATTERN,
  PLUGIN_ID_PATTERN,
  type PluginLocalizedText,
} from '@floway-dev/plugin-contracts';

export const PLUGIN_ARCHIVE_EXTENSION = '.flwplg' as const;
export const formatPluginArchiveFilename = (pluginId: string, version: string): string => {
  const safeVersion = version.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return `${pluginId}-${safeVersion}${PLUGIN_ARCHIVE_EXTENSION}`;
};
export const PLUGIN_MANIFEST_SCHEMA_VERSION = 2 as const;
export const HOST_CONTRACT_EPOCH = 2 as const;

const isOwnedNamespacedContributionId = (pluginId: string, contributionId: string): boolean =>
  parseOwnedContributionSlug(pluginId, contributionId) !== null;

const hasUniqueKeys = <T>(items: readonly T[], keyOf: (item: T) => string): boolean => {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
};

const uniqueNonEmptyStringsSchema = z.array(z.string().min(1)).refine(
  items => new Set(items).size === items.length,
  { message: 'List must not contain duplicate entries' },
);

const pluginInternalHostModulesSchema = z.object({
  server: uniqueNonEmptyStringsSchema.exactOptional(),
  web: uniqueNonEmptyStringsSchema.exactOptional(),
}).strict();

const pluginLocalizedTextSchema = z
  .unknown()
  .transform((raw, ctx): PluginLocalizedText => {
    const parsed = parsePluginLocalizedText(raw);
    if (!parsed.ok) {
      for (const issue of parsed.issues) {
        ctx.addIssue({
          code: 'custom',
          path: [...issue.path],
          message: issue.message,
        });
      }
      return z.NEVER;
    }
    return parsed.value;
  });

export const pluginUpstreamContributionSchema = z.object({
  kind: z.string().regex(
    PLUGIN_CONTRIBUTION_ID_PATTERN,
    'Upstream kind must be "<pluginId>:<slug>" or a bare built-in slug',
  ),
  displayName: pluginLocalizedTextSchema,
  overridesBuiltin: z.boolean().exactOptional(),
}).strict();

const pluginControlRoutesAuthPolicySchema = z.enum(['admin', 'authenticated']);

const pluginControlRoutesContributionSchema = z.object({
  auth: pluginControlRoutesAuthPolicySchema.default('admin'),
}).strict();

const pluginPanelContributionSchema = z.object({
  title: pluginLocalizedTextSchema.exactOptional(),
}).strict();

const pluginContributionsSchema = z.object({
  upstreams: z.array(pluginUpstreamContributionSchema).exactOptional(),
  controlRoutes: pluginControlRoutesContributionSchema.exactOptional(),
  panel: pluginPanelContributionSchema.exactOptional(),
}).strict().refine(
  contributions => contributions.upstreams === undefined || hasUniqueKeys(contributions.upstreams, upstream => upstream.kind),
  { message: 'contributions.upstreams contains duplicate upstream kinds' },
);

export const validatePluginContributionsSideEntries = (
  entry: {
    readonly contributions: PluginContributions;
    readonly server?: unknown;
    readonly web?: unknown;
  },
  ctx: z.RefinementCtx,
): void => {
  if (entry.contributions.controlRoutes !== undefined && entry.server === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'controlRoutes'],
      message: 'contributions.controlRoutes requires a server entry.',
    });
  }
  if (entry.contributions.panel !== undefined && entry.web === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'panel'],
      message: 'contributions.panel requires a web entry.',
    });
  }
};

export const validatePluginContributionsOwnership = (
  pluginId: string,
  contributions: PluginContributions,
  ctx: z.RefinementCtx,
): void => {
  for (const [index, upstream] of (contributions.upstreams ?? []).entries()) {
    if (upstream.overridesBuiltin === true) {
      if (!PLUGIN_CONTRIBUTION_SLUG_PATTERN.test(upstream.kind)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'upstreams', index, 'kind'],
          message: `Built-in override upstream kind "${upstream.kind}" must be a bare built-in slug without a plugin namespace.`,
        });
      }
      continue;
    }

    if (!isOwnedNamespacedContributionId(pluginId, upstream.kind)) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'upstreams', index, 'kind'],
        message: `Upstream kind "${upstream.kind}" must be namespaced as "${pluginId}:<slug>" (or set overridesBuiltin: true to replace a built-in upstream).`,
      });
    }
  }
};

const packageSymbolHashesSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), z.string().min(1)),
);

const pluginHostCompatSchema = z.object({
  hostContractEpoch: z.number().int().positive(),
  server: packageSymbolHashesSchema.exactOptional(),
  web: packageSymbolHashesSchema.exactOptional(),
}).strict();

const pluginServerEntrySchema = z.object({
  entry: pluginArchivePathSchema,
}).strict();

const pluginWebEntrySchema = z.object({
  entry: pluginArchivePathSchema,
  styles: z.array(pluginArchivePathSchema).exactOptional(),
  locales: z.record(z.string().min(1), pluginArchivePathSchema).exactOptional(),
}).strict();

export const pluginMetadataFields = {
  id: z.string().regex(PLUGIN_ID_PATTERN, `Plugin id must match ${PLUGIN_ID_PATTERN}`),
  name: pluginLocalizedTextSchema,
  version: z.string().min(1),
  description: pluginLocalizedTextSchema.exactOptional(),
  author: z.string().exactOptional(),
  homepage: z.url({ protocol: /^https?$/ }).exactOptional(),
  contributions: pluginContributionsSchema,
  internalHostModules: pluginInternalHostModulesSchema.exactOptional(),
};

export interface PluginInternalHostModules {
  readonly server?: readonly string[];
  readonly web?: readonly string[];
}
export interface PluginUpstreamContribution {
  readonly kind: string;
  readonly displayName: PluginLocalizedText;
  readonly overridesBuiltin?: boolean;
}
export type PluginControlRoutesAuthPolicy = 'admin' | 'authenticated';
export interface PluginControlRoutesContribution {
  readonly auth: PluginControlRoutesAuthPolicy;
}
export interface PluginControlRoutesContributionInput {
  readonly auth?: PluginControlRoutesAuthPolicy;
}
export interface PluginPanelContribution {
  readonly title?: PluginLocalizedText;
}
export interface PluginContributions {
  readonly upstreams?: readonly PluginUpstreamContribution[];
  readonly controlRoutes?: PluginControlRoutesContribution;
  readonly panel?: PluginPanelContribution;
}
export interface PluginContributionsInput {
  readonly upstreams?: readonly PluginUpstreamContribution[];
  readonly controlRoutes?: PluginControlRoutesContributionInput;
  readonly panel?: PluginPanelContribution;
}
export type PluginHostCompat = {
  readonly hostContractEpoch: number;
  readonly server?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly web?: Readonly<Record<string, Readonly<Record<string, string>>>>;
};
export type PluginServerEntry = Readonly<z.output<typeof pluginServerEntrySchema>>;
export type PluginWebEntry = {
  readonly entry: string;
  readonly styles?: readonly string[];
  readonly locales?: Readonly<Record<string, string>>;
};
export type PluginManifest = {
  readonly schemaVersion: typeof PLUGIN_MANIFEST_SCHEMA_VERSION;
  readonly id: string;
  readonly name: PluginLocalizedText;
  readonly version: string;
  readonly description?: PluginLocalizedText;
  readonly author?: string;
  readonly homepage?: string;
  readonly hostCompat: PluginHostCompat;
  readonly contributions: PluginContributions;
  readonly internalHostModules?: PluginInternalHostModules;
  readonly server?: PluginServerEntry;
  readonly web?: PluginWebEntry;
};

export const collectDeclaredWebAssetPaths = (manifest: PluginManifest): readonly string[] => {
  if (manifest.web === undefined) return [];
  const paths = new Set<string>([manifest.web.entry]);
  for (const stylePath of manifest.web.styles ?? []) paths.add(stylePath);
  for (const localePath of Object.values(manifest.web.locales ?? {})) paths.add(localePath);
  return [...paths];
};

export const pluginManifestSchema = z.object({
  schemaVersion: z.literal(PLUGIN_MANIFEST_SCHEMA_VERSION),
  ...pluginMetadataFields,
  hostCompat: pluginHostCompatSchema,
  server: pluginServerEntrySchema.exactOptional(),
  web: pluginWebEntrySchema.exactOptional(),
}).strict()
  .superRefine((manifest, ctx) => {
    validatePluginContributionsOwnership(manifest.id, manifest.contributions, ctx);
    validatePluginContributionsSideEntries(manifest, ctx);
  })
  .refine(
    manifest => manifest.server !== undefined || manifest.web !== undefined,
    { message: 'Plugin manifest must declare at least one of server or web entry' },
  )
  .refine(
    manifest => manifest.server === undefined || !collectDeclaredWebAssetPaths(manifest).includes(manifest.server.entry),
    { message: 'Server entry path must not overlap with declared web assets' },
  );

export const parsePluginManifest = (raw: unknown): PluginManifest =>
  pluginManifestSchema.parse(raw);

export const readUnsupportedManifestSchemaVersion = (raw: unknown): string | null => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || !('schemaVersion' in raw)) {
    return null;
  }
  const version = (raw as { schemaVersion?: unknown }).schemaVersion;
  if (version === PLUGIN_MANIFEST_SCHEMA_VERSION) return null;
  return JSON.stringify(version);
};
