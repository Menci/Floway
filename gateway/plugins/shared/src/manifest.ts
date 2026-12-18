// Plugins always adapt to the host; the host may freely break plugin
// compatibility without backwards-compatibility shims. `HOST_CONTRACT_EPOCH`
// marks intentional contract breaks, and per-symbol hashes surface drift.

import { z } from 'zod';

import { pluginArchivePathSchema } from './archive-path.ts';
import { UPSTREAM_KIND_PATTERN } from '@floway-dev/upstream-shared';

export const PLUGIN_ARCHIVE_EXTENSION = '.flwplg' as const;
export const PLUGIN_MANIFEST_SCHEMA_VERSION = 1 as const;
export const HOST_CONTRACT_EPOCH = 1 as const;
export const PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const pluginUpstreamContributionSchema = z.object({
  kind: z.string().regex(UPSTREAM_KIND_PATTERN, 'Upstream kind must be a lowercase slug'),
  displayName: z.string().min(1),
}).strict();

export const pluginContributionsSchema = z.object({
  upstreams: z.array(pluginUpstreamContributionSchema).exactOptional(),
}).strict().refine(
  contributions => {
    if (contributions.upstreams === undefined) return true;
    const seen = new Set<string>();
    for (const upstream of contributions.upstreams) {
      if (seen.has(upstream.kind)) return false;
      seen.add(upstream.kind);
    }
    return true;
  },
  { message: 'contributions.upstreams contains duplicate upstream kinds' },
);

const packageSymbolHashesSchema = z.record(
  z.string().min(1),
  z.record(z.string().min(1), z.string().min(1)),
);

export const pluginHostCompatSchema = z.object({
  hostContractEpoch: z.number().int().positive(),
  server: packageSymbolHashesSchema.exactOptional(),
  web: packageSymbolHashesSchema.exactOptional(),
}).strict();

export const pluginServerEntrySchema = z.object({
  entry: pluginArchivePathSchema,
}).strict();

export const pluginWebEntrySchema = z.object({
  entry: pluginArchivePathSchema,
  styles: z.array(pluginArchivePathSchema).exactOptional(),
  locales: z.record(z.string().min(1), pluginArchivePathSchema).exactOptional(),
}).strict();

export const pluginManifestSchema = z.object({
  schemaVersion: z.literal(PLUGIN_MANIFEST_SCHEMA_VERSION),
  id: z.string().regex(PLUGIN_ID_PATTERN, 'Plugin id must match /^[a-z0-9][a-z0-9._-]{0,63}$/'),
  name: z.string().min(1),
  version: z.string().min(1),
  description: z.string().exactOptional(),
  author: z.string().exactOptional(),
  homepage: z.url({ protocol: /^https?$/ }).exactOptional(),
  hostCompat: pluginHostCompatSchema,
  contributions: pluginContributionsSchema,
  server: pluginServerEntrySchema.exactOptional(),
  web: pluginWebEntrySchema.exactOptional(),
}).strict().refine(
  manifest => manifest.server !== undefined || manifest.web !== undefined,
  { message: 'Plugin manifest must declare at least one of server or web entry' },
);

export type PluginUpstreamContribution = Readonly<z.output<typeof pluginUpstreamContributionSchema>>;
export type PluginContributions = {
  readonly upstreams?: readonly PluginUpstreamContribution[];
};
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

export const collectDeclaredWebAssetPaths = (manifest: PluginManifest): readonly string[] => {
  if (manifest.web === undefined) return [];
  const paths = new Set<string>([manifest.web.entry]);
  for (const stylePath of manifest.web.styles ?? []) paths.add(stylePath);
  for (const localePath of Object.values(manifest.web.locales ?? {})) paths.add(localePath);
  return [...paths];
};
