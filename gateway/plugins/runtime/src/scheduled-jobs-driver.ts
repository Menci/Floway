import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from './contribution-driver.ts';
import type { PluginManager } from './manager.ts';
import type {
  PluginDiagnosticItem,
  PluginManifest,
  PluginScheduledJobContext,
  PluginScheduledJobHandler,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

export type PluginScheduledJobExecutor = (
  pluginId: string,
  jobId: string,
  ctx: PluginScheduledJobContext,
) => Promise<void>;

export class PluginScheduledJobsRegistry {
  private readonly jobsByPlugin = new Map<string, Map<string, PluginScheduledJobHandler>>();

  setPluginJobs(
    pluginId: string,
    jobs: ReadonlyMap<string, PluginScheduledJobHandler>,
  ): boolean {
    if (jobs.size === 0) {
      return this.clearPlugin(pluginId);
    }

    const previous = this.jobsByPlugin.get(pluginId);
    if (
      previous !== undefined
      && previous.size === jobs.size
      && [...jobs.entries()].every(([jobId, handler]) => previous.get(jobId) === handler)
    ) {
      return false;
    }

    this.jobsByPlugin.set(pluginId, new Map(jobs));
    return true;
  }

  clearPlugin(pluginId: string): boolean {
    return this.jobsByPlugin.delete(pluginId);
  }

  get(pluginId: string, jobId: string): PluginScheduledJobHandler | null {
    return this.jobsByPlugin.get(pluginId)?.get(jobId) ?? null;
  }

  listJobIds(pluginId: string): readonly string[] {
    return [...(this.jobsByPlugin.get(pluginId)?.keys() ?? [])];
  }
}

interface RawScheduledJobRegistration {
  readonly id: unknown;
  readonly handler: unknown;
}

const stagePluginScheduledJobs = (
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly RawScheduledJobRegistration[],
) => {
  const declaredJobs = manifest.contributions.scheduledJobs ?? [];
  const declaredIds = new Set(declaredJobs.map(entry => entry.id));

  const diagnostics: PluginDiagnosticItem[] = [];
  const healthyJobs = new Map<string, PluginScheduledJobHandler>();
  const seenIds = new Set<string>();

  for (const { id, handler } of registrations) {
    if (typeof id !== 'string' || id.length === 0) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered a scheduled job with an invalid id.`,
        detail: String(id),
      });
      continue;
    }

    if (!declaredIds.has(id)) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered scheduled job "${id}" which is not declared in manifest.json contributions.scheduledJobs.`,
        detail: id,
      });
      continue;
    }

    if (seenIds.has(id)) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered duplicate scheduled job "${id}".`,
        detail: id,
      });
      continue;
    }
    seenIds.add(id);

    if (typeof handler !== 'function') {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered scheduled job "${id}" with a non-function handler.`,
        detail: id,
      });
      continue;
    }

    healthyJobs.set(id, handler as PluginScheduledJobHandler);
  }

  for (const declared of declaredJobs) {
    if (seenIds.has(declared.id)) continue;
    diagnostics.push({
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Plugin "${pluginId}" declared scheduled job "${declared.id}" in manifest.json but did not register it during setup().`,
      detail: declared.id,
    });
  }

  return {
    declaredCount: declaredJobs.length,
    diagnostics,
    healthyJobs,
  };
};

export class ScheduledJobsPluginDriver implements PluginContributionDriver<unknown> {
  readonly type = 'scheduledJobs' as const;

  constructor(private readonly registry: PluginScheduledJobsRegistry) {}

  inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usage = new Map<string, readonly PluginUsageRef[]>();
    for (const pluginId of manifests.keys()) {
      usage.set(pluginId, []);
    }
    return Promise.resolve(usage);
  }

  validateUpdate(): ContributionUpdateValidationResult {
    return { ok: true };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const registrations: RawScheduledJobRegistration[] = [];
    const registry = this.registry;

    return {
      attachContext(ctx) {
        ctx.registerScheduledJob = (id: unknown, handler: unknown) => {
          registrations.push({ id, handler });
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = stagePluginScheduledJobs(pluginId, manifest, registrations);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyJobs.size > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate(): ContributionActivationSummary {
        const staged = stagePluginScheduledJobs(pluginId, manifest, registrations);
        const overlayChanged = registry.setPluginJobs(pluginId, staged.healthyJobs);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyJobs.size > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged,
          diagnostics: staged.diagnostics,
        };
      },
    };
  }

  deactivate(pluginId: string): boolean {
    return this.registry.clearPlugin(pluginId);
  }

  commitChanges(): void {}

  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: unknown,
    requirements?: Readonly<Record<string, readonly string[]>>,
  ): Promise<readonly string[]> {
    const requested = requirements?.[this.type];
    if (requested === undefined || requested.length === 0) {
      return Promise.resolve([]);
    }

    const targetIds = new Set(requested);
    const matching: string[] = [];
    for (const record of records) {
      const declared = record.manifest.contributions.scheduledJobs ?? [];
      if (declared.some(entry => targetIds.has(entry.id))) {
        matching.push(record.id);
      }
    }
    return Promise.resolve(matching);
  }
}

export const createPluginScheduledJobExecutor = (
  pluginManager: PluginManager,
  registry: PluginScheduledJobsRegistry,
  resolveBindings: () => { readonly repo: Repo; readonly fileStore: FileStore },
): PluginScheduledJobExecutor =>
  async (pluginId, jobId, ctx) => {
    await pluginManager.withPluginLease(
      { scheduledJobs: [jobId] },
      resolveBindings,
      async () => {
        const handler = registry.get(pluginId, jobId);
        if (handler === null) {
          throw new Error(
            `Scheduled job "${jobId}" for plugin "${pluginId}" is not registered on the active server runtime`,
          );
        }
        await handler(ctx);
      },
    );
  };
