import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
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
  validateCustomModelMetadataEnricher,
  type CustomModelMetadataStorageBindings,
} from '@floway-dev/upstream-custom';
import type { CustomModelMetadataEnricher } from '@floway-dev/upstream-custom-shared';

const errorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));

interface StagedCustomModelMetadata {
  readonly healthyEnricher: CustomModelMetadataEnricher | null;
  readonly diagnostics: PluginDiagnosticItem[];
  readonly hasDeclaredContributions: boolean;
  readonly hasActiveContributions: boolean;
  readonly hasErrors: boolean;
}

const stagePluginMetadataEnricher = (
  pluginId: string,
  manifest: PluginManifest,
  captured: readonly unknown[],
): StagedCustomModelMetadata => {
  const declared = manifest.contributions.customModelMetadata !== undefined;
  const diagnostics: PluginDiagnosticItem[] = [];
  let healthyEnricher: CustomModelMetadataEnricher | null = null;

  if (!declared) {
    if (captured.length > 0) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" called registerCustomModelMetadata() without declaring contributions.customModelMetadata in manifest.json.`,
        detail: pluginId,
      });
    }
    return {
      healthyEnricher: null,
      diagnostics,
      hasDeclaredContributions: false,
      hasActiveContributions: false,
      hasErrors: diagnostics.length > 0,
    };
  }

  if (captured.length === 0) {
    diagnostics.push({
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Plugin "${pluginId}" declared contributions.customModelMetadata in manifest.json but did not call registerCustomModelMetadata() during setup().`,
      detail: pluginId,
    });
  }

  let seenRegistration = false;
  for (const rawEnricher of captured) {
    if (seenRegistration) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" called registerCustomModelMetadata() more than once during setup().`,
        detail: pluginId,
      });
      continue;
    }
    seenRegistration = true;

    try {
      healthyEnricher = validateCustomModelMetadataEnricher(pluginId, rawEnricher);
    } catch (error) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered an invalid custom model metadata enricher: ${errorMessage(error)}`,
        detail: pluginId,
      });
    }
  }

  return {
    healthyEnricher,
    diagnostics,
    hasDeclaredContributions: true,
    hasActiveContributions: healthyEnricher !== null,
    hasErrors: diagnostics.some(item => item.severity === 'error'),
  };
};

export class CustomModelMetadataPluginDriver implements PluginContributionDriver<Pick<Repo, 'upstreams'>> {
  readonly type = 'customModelMetadata';

  async inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usageByPluginId = new Map<string, PluginUsageRef[]>();
    const declaredPluginIds = new Set<string>();
    for (const [pluginId, manifest] of manifests) {
      usageByPluginId.set(pluginId, []);
      if (manifest.contributions.customModelMetadata !== undefined) {
        declaredPluginIds.add(pluginId);
      }
    }
    if (declaredPluginIds.size === 0) return usageByPluginId;

    const upstreams = await repo.upstreams.list();
    for (const upstream of upstreams) {
      if (upstream.kind !== 'custom') continue;
      for (const providerId of assertCustomUpstreamRecord(upstream).config.metadataProviders ?? []) {
        if (!declaredPluginIds.has(providerId)) continue;
        usageByPluginId.get(providerId)!.push({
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
    if (nextManifest.contributions.customModelMetadata !== undefined) return { ok: true };
    const orphanedUsage = usage.filter(ref => ref.contributionType === this.type);
    if (orphanedUsage.length === 0) return { ok: true };
    return {
      ok: false,
      error: 'Cannot update plugin: custom model metadata contribution is still in use.',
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
        ctx.registerCustomModelMetadata = (enricher: unknown) => {
          captured.push(enricher);
        };
      },
      preflight: (): ContributionActivationSummary => {
        const staged = stagePluginMetadataEnricher(pluginId, manifest, captured);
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
        const staged = stagePluginMetadataEnricher(pluginId, manifest, captured);
        const overlayChanged = customModelMetadataRegistry.setPluginEnricher(
          pluginId,
          staged.healthyEnricher,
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
    return customModelMetadataRegistry.clearPluginEnricher(pluginId);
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
      if (record.manifest.contributions.customModelMetadata !== undefined && targetIds.has(record.id)) {
        matching.push(record.id);
      }
    }
    return matching;
  }
}
