// Plugins always adapt to the host; the host may freely break plugin
// compatibility without backwards-compatibility shims. `HOST_CONTRACT_EPOCH`
// marks intentional contract breaks, and per-symbol hashes surface drift.

import { z } from 'zod';

import { pluginArchivePathSchema } from './archive-path.ts';
import {
  isNamespacedContributionId,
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

export const PIPELINE_STAGE_ANCHORS = [
  'before-read-body',
  'after-parse',
  'after-routing',
  'per-attempt',
] as const;

export type PipelineStageAnchor = (typeof PIPELINE_STAGE_ANCHORS)[number];

export const DATA_PLANE_PIPELINE_ROUTE_KEYS = [
  'alphaSearch',
  'openaiChatCompletions',
  'openaiResponses',
  'openaiResponsesCompact',
  'openaiResponsesInputTokens',
  'anthropicMessages',
  'anthropicMessagesCountTokens',
  'geminiGenerateContent',
  'openaiEmbeddings',
  'openaiCompletions',
  'openaiImagesGenerations',
  'openaiImagesEdits',
  'openaiAudioSpeech',
  'openaiAudioTranscriptions',
  'cohereV1Rerank',
  'cohereV2Rerank',
  'jinaV1Rerank',
  'voyageV1Rerank',
  'typesafeSystemOne',
  'openAiDecisions',
  'geminiDecisions',
] as const;

export type DataPlanePipelineRouteKey = (typeof DATA_PLANE_PIPELINE_ROUTE_KEYS)[number];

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

const pluginCustomModelMetadataContributionSchema = z.object({}).strict();

const pluginControlRoutesAuthPolicySchema = z.enum(['admin', 'authenticated']);

const pluginControlRoutesContributionSchema = z.object({
  auth: pluginControlRoutesAuthPolicySchema.default('admin'),
}).strict();

const pluginPanelContributionSchema = z.object({
  title: pluginLocalizedTextSchema.exactOptional(),
}).strict();

const pluginModelsCatalogContributionEntrySchema = z.object({
  id: z.string().refine(
    isNamespacedContributionId,
    { message: 'Models catalog contribution id must be "<pluginId>:<slug>"' },
  ),
  order: z.number().int().exactOptional(),
}).strict();

const pluginModelsCatalogContributionsSchema = z.object({
  transforms: z.array(pluginModelsCatalogContributionEntrySchema)
    .min(1, 'contributions.modelsCatalog.transforms must contain at least one transform when provided')
    .exactOptional(),
  formatters: z.array(pluginModelsCatalogContributionEntrySchema)
    .min(1, 'contributions.modelsCatalog.formatters must contain at least one formatter when provided')
    .exactOptional(),
}).strict().refine(
  catalog => catalog.transforms !== undefined || catalog.formatters !== undefined,
  { message: 'contributions.modelsCatalog must declare at least one transform or formatter' },
).refine(
  catalog => catalog.transforms === undefined || hasUniqueKeys(catalog.transforms, entry => entry.id),
  { message: 'contributions.modelsCatalog.transforms contains duplicate transform ids' },
).refine(
  catalog => catalog.formatters === undefined || hasUniqueKeys(catalog.formatters, entry => entry.id),
  { message: 'contributions.modelsCatalog.formatters contains duplicate formatter ids' },
);

const uniquePipelineRoutesSchema = z.array(z.enum(DATA_PLANE_PIPELINE_ROUTE_KEYS)).min(1).refine(
  routes => new Set(routes).size === routes.length,
  { message: 'Pipeline stage routes must not contain duplicate entries' },
);

const pluginPipelineStageContributionSchema = z.object({
  id: z.string().refine(
    isNamespacedContributionId,
    'Pipeline stage id must be "<pluginId>:<slug>"',
  ),
  anchor: z.enum(PIPELINE_STAGE_ANCHORS),
  routes: uniquePipelineRoutesSchema.exactOptional(),
  order: z.number().int().exactOptional(),
}).strict();
const pluginScheduledJobContributionSchema = z.object({
  id: z.string().refine(
    isNamespacedContributionId,
    'Scheduled job id must be "<pluginId>:<slug>"',
  ),
  intervalMs: z.number().refine(
    value => Number.isSafeInteger(value) && value >= 1,
    'Scheduled job intervalMs must be a positive safe integer',
  ),
}).strict();

const pluginContributionsSchema = z.object({
  upstreams: z.array(pluginUpstreamContributionSchema).exactOptional(),
  customModelMetadata: pluginCustomModelMetadataContributionSchema.exactOptional(),
  modelsCatalog: pluginModelsCatalogContributionsSchema.exactOptional(),
  pipelineStages: z.array(pluginPipelineStageContributionSchema)
    .min(1, 'contributions.pipelineStages must contain at least one stage when provided')
    .exactOptional(),
  scheduledJobs: z.array(pluginScheduledJobContributionSchema)
    .min(1, 'contributions.scheduledJobs must contain at least one job when provided')
    .exactOptional(),
  controlRoutes: pluginControlRoutesContributionSchema.exactOptional(),
  panel: pluginPanelContributionSchema.exactOptional(),
}).strict().superRefine((contributions, ctx) => {
  if (
    contributions.upstreams !== undefined
    && !hasUniqueKeys(contributions.upstreams, upstream => upstream.kind)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['upstreams'],
      message: 'contributions.upstreams contains duplicate upstream kinds',
    });
  }
  if (
    contributions.pipelineStages !== undefined
    && !hasUniqueKeys(contributions.pipelineStages, stage => stage.id)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['pipelineStages'],
      message: 'contributions.pipelineStages contains duplicate stage ids',
    });
  }
  if (
    contributions.scheduledJobs !== undefined
    && !hasUniqueKeys(contributions.scheduledJobs, job => job.id)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['scheduledJobs'],
      message: 'contributions.scheduledJobs contains duplicate job ids',
    });
  }
});

export const validatePluginContributions = (
  pluginId: string,
  contributions: PluginContributions,
  entries: { readonly hasServer: boolean; readonly hasWeb: boolean },
  ctx: z.RefinementCtx,
): void => {
  if (contributions.modelsCatalog !== undefined && !entries.hasServer) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'modelsCatalog'],
      message: 'contributions.modelsCatalog requires a server entry',
    });
  }
  if (contributions.controlRoutes !== undefined && !entries.hasServer) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'controlRoutes'],
      message: 'contributions.controlRoutes requires a server entry.',
    });
  }
  if (contributions.panel !== undefined && !entries.hasWeb) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'panel'],
      message: 'contributions.panel requires a web entry.',
    });
  }
  for (const [index, upstream] of (contributions.upstreams ?? []).entries()) {
    if (!PLUGIN_CONTRIBUTION_ID_PATTERN.test(upstream.kind)) continue;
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
  for (const [section, label] of [['transforms', 'transform'], ['formatters', 'formatter']] as const) {
    for (const [index, entry] of (contributions.modelsCatalog?.[section] ?? []).entries()) {
      if (!isNamespacedContributionId(entry.id)) continue;
      if (!isOwnedNamespacedContributionId(pluginId, entry.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['contributions', 'modelsCatalog', section, index, 'id'],
          message: `Models catalog ${label} id "${entry.id}" must be namespaced as "${pluginId}:<slug>".`,
        });
      }
    }
  }

  if (contributions.customModelMetadata !== undefined && !entries.hasServer) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'customModelMetadata'],
      message: 'contributions.customModelMetadata requires a server entry',
    });
  }

  const pipelineStages = contributions.pipelineStages ?? [];
  if (pipelineStages.length > 0 && !entries.hasServer) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'pipelineStages'],
      message: 'contributions.pipelineStages requires a server entry',
    });
  }
  for (const [index, stage] of pipelineStages.entries()) {
    if (!isNamespacedContributionId(stage.id)) continue;
    if (!isOwnedNamespacedContributionId(pluginId, stage.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'pipelineStages', index, 'id'],
        message: `Pipeline stage id "${stage.id}" must be namespaced as "${pluginId}:<slug>".`,
      });
    }
  }

  const scheduledJobs = contributions.scheduledJobs ?? [];
  if (scheduledJobs.length > 0 && !entries.hasServer) {
    ctx.addIssue({
      code: 'custom',
      path: ['contributions', 'scheduledJobs'],
      message: 'contributions.scheduledJobs requires a server entry',
    });
  }
  for (const [index, job] of scheduledJobs.entries()) {
    if (!isNamespacedContributionId(job.id)) continue;
    if (!isOwnedNamespacedContributionId(pluginId, job.id)) {
      ctx.addIssue({
        code: 'custom',
        path: ['contributions', 'scheduledJobs', index, 'id'],
        message: `Scheduled job id "${job.id}" must be namespaced as "${pluginId}:<slug>".`,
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
export type PluginCustomModelMetadataContribution = Readonly<Record<string, never>>;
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
export interface PluginModelsCatalogContributionEntry {
  readonly id: string;
  readonly order?: number;
}
export interface PluginModelsCatalogContributions {
  readonly transforms?: readonly PluginModelsCatalogContributionEntry[];
  readonly formatters?: readonly PluginModelsCatalogContributionEntry[];
}
export interface PluginPipelineStageContribution {
  readonly id: string;
  readonly anchor: PipelineStageAnchor;
  readonly routes?: readonly DataPlanePipelineRouteKey[];
  readonly order?: number;
}
export interface PluginScheduledJobContribution {
  /** Namespaced job identifier (`<pluginId>:<slug>`), matched during server `setup(ctx)`. */
  readonly id: string;
  /** Minimum delay in milliseconds after a finished run before the next claim (positive safe integer). */
  readonly intervalMs: number;
}
export interface PluginContributions {
  readonly upstreams?: readonly PluginUpstreamContribution[];
  readonly customModelMetadata?: PluginCustomModelMetadataContribution;
  readonly modelsCatalog?: PluginModelsCatalogContributions;
  readonly pipelineStages?: readonly PluginPipelineStageContribution[];
  readonly scheduledJobs?: readonly PluginScheduledJobContribution[];
  readonly controlRoutes?: PluginControlRoutesContribution;
  readonly panel?: PluginPanelContribution;
}
export interface PluginContributionsInput {
  readonly upstreams?: readonly PluginUpstreamContribution[];
  readonly customModelMetadata?: PluginCustomModelMetadataContribution;
  readonly modelsCatalog?: PluginModelsCatalogContributions;
  readonly pipelineStages?: readonly PluginPipelineStageContribution[];
  readonly scheduledJobs?: readonly PluginScheduledJobContribution[];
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
    validatePluginContributions(
      manifest.id,
      manifest.contributions,
      { hasServer: manifest.server !== undefined, hasWeb: manifest.web !== undefined },
      ctx,
    );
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
