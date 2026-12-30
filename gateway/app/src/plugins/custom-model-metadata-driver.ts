import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDescriptor,
  PluginContributionDriver,
  PluginManifestEntry,
} from '@floway-dev/gateway-plugins';
import type {
  PluginDiagnosticItem,
  PluginLeaseRequirements,
  PluginManifest,
  PluginServerContext,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import {
  assertCustomUpstreamRecord,
  customModelMetadataRegistry,
  validateCustomModelMetadataProvider,
  type CustomModelMetadataProvider,
  type CustomModelMetadataStorageBindings,
} from '@floway-dev/upstream-custom';
import { isRecord } from '@floway-dev/upstream-shared';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface StagedCustomModelMetadata {
  readonly healthyProviders: CustomModelMetadataProvider[];
  readonly diagnostics: PluginDiagnosticItem[];
  readonly hasDeclaredContributions: boolean;
  readonly hasActiveContributions: boolean;
  readonly hasErrors: boolean;
}

const stageSingleProvider = (
  pluginId: string,
  declaredIds: ReadonlySet<string>,
  seenIds: Set<string>,
  rawProvider: unknown,
): { readonly provider?: CustomModelMetadataProvider; readonly diagnostic?: PluginDiagnosticItem } => {
  let provider: CustomModelMetadataProvider;
  try {
    provider = validateCustomModelMetadataProvider(rawProvider);
  } catch (error) {
    const candidateId = isRecord(rawProvider) && typeof rawProvider.id === 'string' && rawProvider.id.length > 0
      ? rawProvider.id
      : undefined;
    return {
      diagnostic: {
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered an invalid custom model metadata provider: ${errorMessage(error)}`,
        ...(candidateId !== undefined ? { detail: candidateId } : {}),
      },
    };
  }

  const { id } = provider;
  if (!declaredIds.has(id)) {
    return {
      diagnostic: {
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered custom model metadata provider "${id}", which is not declared in manifest.json contributions.customModelMetadata.`,
        detail: id,
      },
    };
  }

  if (seenIds.has(id)) {
    return {
      diagnostic: {
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered duplicate custom model metadata provider "${id}".`,
        detail: id,
      },
    };
  }
  seenIds.add(id);

  return { provider };
};

const stagePluginMetadataProviders = (
  pluginId: string,
  manifest: PluginManifest,
  captured: readonly unknown[],
): StagedCustomModelMetadata => {
  const declaredProviders = manifest.contributions.customModelMetadata ?? [];
  const declaredIds = new Set(declaredProviders.map(entry => entry.id));
  const seenIds = new Set<string>();
  const healthyProviders: CustomModelMetadataProvider[] = [];
  const diagnostics: PluginDiagnosticItem[] = [];

  for (const rawProvider of captured) {
    const staged = stageSingleProvider(pluginId, declaredIds, seenIds, rawProvider);
    if (staged.diagnostic !== undefined) diagnostics.push(staged.diagnostic);
    if (staged.provider !== undefined) healthyProviders.push(staged.provider);
  }

  for (const declared of declaredProviders) {
    if (!seenIds.has(declared.id)) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" declared custom model metadata provider "${declared.id}" in manifest.json but did not register it during setup().`,
        detail: declared.id,
      });
    }
  }

  return {
    healthyProviders,
    diagnostics,
    hasDeclaredContributions: declaredProviders.length > 0,
    hasActiveContributions: healthyProviders.length > 0,
    hasErrors: diagnostics.some(item => item.severity === 'error'),
  };
};

export class CustomModelMetadataPluginDriver implements PluginContributionDriver<Pick<Repo, 'upstreams'>> {
  readonly type = 'customModelMetadata';

  listDeclaredContributions(manifest: PluginManifest): readonly PluginContributionDescriptor[] {
    return manifest.contributions.customModelMetadata ?? [];
  }

  async inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usageByPluginId = new Map<string, PluginUsageRef[]>();
    const pluginIdByProviderId = new Map<string, string>();
    for (const [pluginId, manifest] of manifests) {
      usageByPluginId.set(pluginId, []);
      for (const entry of manifest.contributions.customModelMetadata ?? []) {
        pluginIdByProviderId.set(entry.id, pluginId);
      }
    }
    if (pluginIdByProviderId.size === 0) return usageByPluginId;

    const upstreams = await repo.upstreams.list();
    for (const upstream of upstreams) {
      if (upstream.kind !== 'custom') continue;
      for (const providerId of assertCustomUpstreamRecord(upstream).config.metadataProviders ?? []) {
        const ownerPluginId = pluginIdByProviderId.get(providerId);
        if (ownerPluginId === undefined) continue;
        usageByPluginId.get(ownerPluginId)!.push({
          contributionType: this.type,
          contributionId: providerId,
          resourceId: upstream.id,
          resourceName: upstream.name,
        });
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
      ref => ref.contributionType === this.type && !nextIds.has(ref.contributionId),
    );
    if (orphanedUsage.length === 0) return { ok: true };
    const droppedIds = [...new Set(orphanedUsage.map(ref => ref.contributionId))];
    return {
      ok: false,
      error: `Cannot update plugin: custom model metadata provider(s) ${droppedIds.join(', ')} are still in use.`,
      inUse: orphanedUsage,
    };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const captured: unknown[] = [];
    let storage: CustomModelMetadataStorageBindings | null = null;
    return {
      attachContext: (ctx: PluginServerContext & Record<string, unknown>) => {
        storage = {
          kv: ctx.kv,
          files: ctx.files,
        };
        ctx.registerCustomModelMetadata = (provider: unknown) => {
          captured.push(provider);
        };
      },
      preflight: (): ContributionActivationSummary => {
        const staged = stagePluginMetadataProviders(pluginId, manifest, captured);
        return {
          hasDeclaredContributions: staged.hasDeclaredContributions,
          hasActiveContributions: staged.hasActiveContributions,
          hasErrors: staged.hasErrors,
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate: (): ContributionActivationSummary => {
        if (storage === null) {
          throw new Error(`Plugin "${pluginId}" setup session activated without attached storage context.`);
        }
        const staged = stagePluginMetadataProviders(pluginId, manifest, captured);
        const overlayChanged = customModelMetadataRegistry.setPluginOverlay(
          pluginId,
          staged.healthyProviders,
          storage,
        );
        return {
          hasDeclaredContributions: staged.hasDeclaredContributions,
          hasActiveContributions: staged.hasActiveContributions,
          hasErrors: staged.hasErrors,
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
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]> {
    let targetIds: ReadonlySet<string>;
    if (requirements !== undefined) {
      const requested = requirements[this.type];
      if (requested === undefined || requested.length === 0) return [];
      targetIds = new Set(requested);
    } else {
      const upstreams = await repo.upstreams.list();
      const referenced = new Set<string>();
      for (const upstream of upstreams) {
        if (upstream.kind !== 'custom') continue;
        const cfg = assertCustomUpstreamRecord(upstream).config;
        if (!cfg.modelsFetch.enabled) continue;
        for (const id of cfg.metadataProviders ?? []) {
          referenced.add(id);
        }
      }
      if (referenced.size === 0) return [];
      targetIds = referenced;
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
