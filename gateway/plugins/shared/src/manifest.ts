// Plugins always adapt to the host; the host may freely break plugin
// compatibility without backwards-compatibility shims. `HOST_CONTRACT_EPOCH`
// marks intentional contract breaks, and per-symbol hashes surface drift.

import { z } from 'zod';

import { pluginArchivePathSchema } from './archive-path.ts';

export const PLUGIN_ARCHIVE_EXTENSION = '.flwplg' as const;
export const formatPluginArchiveFilename = (pluginId: string, version: string): string => {
  const safeVersion = version.replace(/[^a-zA-Z0-9._-]+/g, '_');
  return `${pluginId}-${safeVersion}${PLUGIN_ARCHIVE_EXTENSION}`;
};
export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1 as const;
export const HOST_CONTRACT_EPOCH = 1 as const;
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PLUGIN_CONTRIBUTION_ID_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

const hasUniqueKeys = <T>(items: readonly T[], keyOf: (item: T) => string): boolean => {
  const seen = new Set<string>();
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) return false;
    seen.add(key);
  }
  return true;
};

export const pluginUpstreamContributionSchema = z.object({
  kind: z.string().regex(PLUGIN_CONTRIBUTION_ID_PATTERN, 'Upstream kind must be a lowercase slug'),
  displayName: z.string().min(1),
}).strict();

const pluginContributionsSchema = z.object({
  upstreams: z.array(pluginUpstreamContributionSchema).exactOptional(),
}).strict().refine(
  contributions => contributions.upstreams === undefined || hasUniqueKeys(contributions.upstreams, upstream => upstream.kind),
  { message: 'contributions.upstreams contains duplicate upstream kinds' },
);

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
  id: z.string().regex(PLUGIN_ID_PATTERN, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{0,63}$/'),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().exactOptional(),
  author: z.string().exactOptional(),
  homepage: z.url({ protocol: /^https?$/ }).exactOptional(),
  contributions: pluginContributionsSchema,
};

export type PluginUpstreamContribution = Readonly<z.output<typeof pluginUpstreamContributionSchema>>;
export interface PluginContributions {
  readonly upstreams?: readonly PluginUpstreamContribution[];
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
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly author?: string;
  readonly homepage?: string;
  readonly hostCompat: PluginHostCompat;
  readonly contributions: PluginContributions;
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
  if (version === undefined) return 'undefined';
  if (typeof version === 'symbol' || typeof version === 'function' || typeof version === 'bigint') {
    return String(version);
  }
  return JSON.stringify(version);
};
