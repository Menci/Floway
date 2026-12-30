import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from './contribution-driver.ts';
import type { PluginManager } from './manager.ts';
import { createPluginFileStore, createPluginKvStore } from './storage.ts';
import type {
  PluginDiagnosticItem,
  PluginManifest,
  PluginScheduledJobHandler,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import type { FileStore } from '@floway-dev/platform';

export interface PluginScheduledJobInvocation {
  readonly signal: AbortSignal;
  readonly runtimeLocation: string | null;
}

export type PluginScheduledJobExecutor = (
  pluginId: string,
  jobId: string,
  invocation: PluginScheduledJobInvocation,
) => Promise<void>;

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

export class ScheduledJobsPluginDriver implements PluginContributionDriver<Pick<Repo, 'pluginScheduledJobs'>> {
  readonly type = 'scheduledJobs' as const;
  private readonly jobsByPlugin = new Map<string, Map<string, PluginScheduledJobHandler>>();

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
      activate: (): ContributionActivationSummary => {
        const staged = stagePluginScheduledJobs(pluginId, manifest, registrations);
        const overlayChanged = this.setPluginJobs(pluginId, staged.healthyJobs);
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
    return this.jobsByPlugin.delete(pluginId);
  }

  commitChanges(): void {}

  async onPluginUpdated(
    pluginId: string,
    nextManifest: PluginManifest,
    repo: Pick<Repo, 'pluginScheduledJobs'>,
  ): Promise<void> {
    const nextJobIds = (nextManifest.contributions.scheduledJobs ?? []).map(job => job.id);
    await repo.pluginScheduledJobs.deleteStaleJobs(pluginId, nextJobIds);
  }

  async onPluginUninstalled(
    pluginId: string,
    repo: Pick<Repo, 'pluginScheduledJobs'>,
  ): Promise<void> {
    await repo.pluginScheduledJobs.deleteAllForPlugin(pluginId);
  }

  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: Pick<Repo, 'pluginScheduledJobs'>,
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

  createExecutor(
    pluginManager: PluginManager,
    resolveBindings: () => { readonly repo: Repo; readonly fileStore: FileStore },
  ): PluginScheduledJobExecutor {
    return async (pluginId, jobId, invocation) => {
      await pluginManager.withPluginLease(
        { [this.type]: [jobId] },
        resolveBindings,
        async () => {
          const handler = this.jobsByPlugin.get(pluginId)?.get(jobId) ?? null;
          if (handler === null) {
            throw new Error(
              `Scheduled job "${jobId}" for plugin "${pluginId}" is not registered on the active server runtime`,
            );
          }
          await handler({
            pluginId,
            signal: invocation.signal,
            runtimeLocation: invocation.runtimeLocation,
            kv: createPluginKvStore(pluginId),
            files: createPluginFileStore(pluginId),
          });
        },
      );
    };
  }

  getHandlerForTesting(pluginId: string, jobId: string): PluginScheduledJobHandler | null {
    return this.jobsByPlugin.get(pluginId)?.get(jobId) ?? null;
  }

  private setPluginJobs(
    pluginId: string,
    jobs: ReadonlyMap<string, PluginScheduledJobHandler>,
  ): boolean {
    if (jobs.size === 0) {
      return this.jobsByPlugin.delete(pluginId);
    }
    this.jobsByPlugin.set(pluginId, new Map(jobs));
    return true;
  }
}
