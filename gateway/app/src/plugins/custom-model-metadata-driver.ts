import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from '@floway-dev/gateway-plugins';
import type {
  PluginCustomModelMetadataContributionEntry,
  PluginDiagnosticItem,
  PluginFileStore,
  PluginKvStore,
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import {
  isRecord,
  upstreamErrorMessage as errorMessage,
} from '@floway-dev/upstream-control-plane';
import {
  customModelMetadataRegistry,
  validateCustomModelMetadataProvider,
  type CustomModelMetadataProvider,
  type CustomModelMetadataStorageBindings,
} from '@floway-dev/upstream-custom';

const CUSTOM_MODEL_METADATA_CONTRIBUTION_TYPE = 'customModelMetadata' as const;

const readCustomUpstreamMetadataProviders = (config: unknown): readonly string[] => {
  if (!isRecord(config) || !Array.isArray(config.metadataProviders)) return [];
  return config.metadataProviders.filter((value): value is string => typeof value === 'string' && value.length > 0);
};

interface StagedSingleProvider {
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly provider?: CustomModelMetadataProvider;
}

const stageSingleProvider = (
  pluginId: string,
  rawProvider: unknown,
  declaredById: ReadonlyMap<string, PluginCustomModelMetadataContributionEntry>,
  seenIds: Set<string>,
): StagedSingleProvider => {
  let provider: CustomModelMetadataProvider;
  try {
    provider = validateCustomModelMetadataProvider(rawProvider);
  } catch (error) {
    const candidateId = isRecord(rawProvider) && typeof rawProvider.id === 'string' && rawProvider.id.length > 0
      ? rawProvider.id
      : '<unknown>';
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: errorMessage(error),
        detail: candidateId,
      }],
    };
  }

  const { id } = provider;
  if (!declaredById.has(id)) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered custom model metadata provider "${id}" which is not declared in manifest.json contributions.customModelMetadata.`,
        detail: id,
      }],
    };
  }

  if (seenIds.has(id)) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered duplicate custom model metadata provider "${id}".`,
        detail: id,
      }],
    };
  }
  seenIds.add(id);

  const activeOwner = customModelMetadataRegistry.getPluginOwner(id);
  if (activeOwner !== null && activeOwner !== pluginId) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Custom model metadata provider "${id}" is already registered by active plugin "${activeOwner}".`,
        detail: activeOwner,
      }],
    };
  }

  return { diagnostics: [], provider };
};

const stagePluginMetadataProviders = (
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly unknown[],
) => {
  const declaredProviders = manifest.contributions.customModelMetadata ?? [];
  const declaredById = new Map(declaredProviders.map(entry => [entry.id, entry]));

  const diagnostics: PluginDiagnosticItem[] = [];
  const healthyProviders: CustomModelMetadataProvider[] = [];
  const seenIds = new Set<string>();

  for (const rawProvider of registrations) {
    const staged = stageSingleProvider(pluginId, rawProvider, declaredById, seenIds);
    diagnostics.push(...staged.diagnostics);
    if (staged.provider !== undefined) {
      healthyProviders.push(staged.provider);
    }
  }

  for (const declared of declaredProviders) {
    if (seenIds.has(declared.id)) continue;
    diagnostics.push({
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Plugin "${pluginId}" declared custom model metadata provider "${declared.id}" in manifest.json but did not register it during setup().`,
      detail: declared.id,
    });
  }

  return {
    declaredCount: declaredProviders.length,
    diagnostics,
    healthyProviders,
  };
};

export class CustomModelMetadataPluginDriver implements PluginContributionDriver<Pick<Repo, 'upstreams'>> {
  readonly type = CUSTOM_MODEL_METADATA_CONTRIBUTION_TYPE;

  async inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usageByPluginId = new Map<string, PluginUsageRef[]>();
    const pluginIdsByProviderId = new Map<string, string[]>();

    for (const [pluginId, manifest] of manifests) {
      usageByPluginId.set(pluginId, []);
      for (const entry of manifest.contributions.customModelMetadata ?? []) {
        let owners = pluginIdsByProviderId.get(entry.id);
        if (owners === undefined) {
          owners = [];
          pluginIdsByProviderId.set(entry.id, owners);
        }
        owners.push(pluginId);
      }
    }

    if (pluginIdsByProviderId.size === 0) return usageByPluginId;

    const upstreams = await repo.upstreams.list();
    for (const upstream of upstreams) {
      if (upstream.kind !== 'custom') continue;
      for (const providerId of readCustomUpstreamMetadataProviders(upstream.config)) {
        const owners = pluginIdsByProviderId.get(providerId);
        if (owners === undefined) continue;
        const ref: PluginUsageRef = {
          contributionType: CUSTOM_MODEL_METADATA_CONTRIBUTION_TYPE,
          contributionId: providerId,
          resourceId: upstream.id,
          resourceName: upstream.name,
        };
        for (const pluginId of owners) {
          usageByPluginId.get(pluginId)!.push(ref);
        }
      }
    }

    return usageByPluginId;
  }

  validateUpdate(
    nextManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ): ContributionUpdateValidationResult {
    const nextIds = new Set((nextManifest.contributions.customModelMetadata ?? []).map(entry => entry.id));
    const orphanedUsage = usage.filter(
      ref => ref.contributionType === CUSTOM_MODEL_METADATA_CONTRIBUTION_TYPE && !nextIds.has(ref.contributionId),
    );
    if (orphanedUsage.length === 0) return { ok: true };

    const droppedIds = [...new Set(orphanedUsage.map(ref => ref.contributionId))];
    return {
      ok: false,
      error: `Update removes custom model metadata provider(s) still in use: ${droppedIds.join(', ')}`,
      inUse: orphanedUsage,
    };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const registrations: unknown[] = [];
    let storage: CustomModelMetadataStorageBindings<PluginKvStore, PluginFileStore> | null = null;

    return {
      attachContext(ctx) {
        storage = {
          kv: ctx.kv as PluginKvStore,
          files: ctx.files as PluginFileStore,
        };
        ctx.registerCustomModelMetadata = (provider: CustomModelMetadataProvider) => {
          registrations.push(provider);
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = stagePluginMetadataProviders(pluginId, manifest, registrations);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyProviders.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate(): ContributionActivationSummary {
        const staged = stagePluginMetadataProviders(pluginId, manifest, registrations);
        if (storage === null) {
          throw new Error(`Plugin "${pluginId}" setup session activated without attached storage context.`);
        }
        const overlayChanged = customModelMetadataRegistry.setPluginOverlay(
          pluginId,
          staged.healthyProviders,
          storage,
        );
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyProviders.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged,
          diagnostics: staged.diagnostics,
        };
      },
    };
  }

  deactivate(pluginId: string): boolean {
    return customModelMetadataRegistry.clearPluginOverlay(pluginId);
  }

  commitChanges(): void {
    // Metadata providers are resolved dynamically during custom `/models`
    // refresh, so overlay updates take effect without recompiling pipelines.
  }

  async resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    repo: Pick<Repo, 'upstreams'>,
    requirements?: Readonly<Record<string, readonly string[]>>,
  ): Promise<readonly string[]> {
    let targetIds: ReadonlySet<string>;
    if (requirements !== undefined) {
      const requested = requirements[this.type];
      if (requested === undefined || requested.length === 0) return [];
      targetIds = new Set(requested);
    } else {
      const upstreams = await repo.upstreams.list();
      const ids = new Set<string>();
      for (const upstream of upstreams) {
        if (upstream.kind !== 'custom') continue;
        for (const providerId of readCustomUpstreamMetadataProviders(upstream.config)) {
          ids.add(providerId);
        }
      }
      if (ids.size === 0) return [];
      targetIds = ids;
    }

    const matching: string[] = [];
    for (const record of records) {
      const declared = record.manifest.contributions.customModelMetadata ?? [];
      if (declared.some(entry => targetIds.has(entry.id))) {
        matching.push(record.id);
      }
    }
    return matching;
  }
}
