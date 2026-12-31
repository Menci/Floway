import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from './contribution-driver.ts';
import type { PluginManager } from './manager.ts';
import { createPluginStorage } from './storage.ts';
import type {
  PluginDiagnosticItem,
  PluginLeaseRequirements,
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

const setupError = (message: string, detail: string): PluginDiagnosticItem => ({
  side: 'server',
  severity: 'error',
  code: 'SETUP_THROW',
  message,
  detail,
});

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
      diagnostics.push(setupError(`Plugin "${pluginId}" registered a scheduled job with an invalid id.`, String(id)));
      continue;
    }
    if (!declaredIds.has(id)) {
      diagnostics.push(setupError(
        `Plugin "${pluginId}" registered scheduled job "${id}" which is not declared in manifest.json contributions.scheduledJobs.`,
        id,
      ));
      continue;
    }
    if (seenIds.has(id)) {
      diagnostics.push(setupError(`Plugin "${pluginId}" registered duplicate scheduled job "${id}".`, id));
      continue;
    }
    seenIds.add(id);
    if (typeof handler !== 'function') {
      diagnostics.push(setupError(`Plugin "${pluginId}" registered scheduled job "${id}" with a non-function handler.`, id));
      continue;
    }
    healthyJobs.set(id, handler as PluginScheduledJobHandler);
  }

  for (const declared of declaredJobs) {
    if (!seenIds.has(declared.id)) {
      diagnostics.push(setupError(
        `Plugin "${pluginId}" declared scheduled job "${declared.id}" in manifest.json but did not register it during setup().`,
        declared.id,
      ));
    }
  }

  return { declaredCount: declaredJobs.length, diagnostics, healthyJobs };
};

export class ScheduledJobsPluginDriver implements PluginContributionDriver<Pick<Repo, 'pluginScheduledJobs'>> {
  readonly type = 'scheduledJobs' as const;
  private readonly jobsByPlugin = new Map<string, ReadonlyMap<string, PluginScheduledJobHandler>>();

  inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    return Promise.resolve(new Map(Array.from(manifests.keys(), id => [id, []])));
  }

  validateUpdate(): ContributionUpdateValidationResult {
    return { ok: true };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const registrations: RawScheduledJobRegistration[] = [];
    const summarize = (apply: boolean): ContributionActivationSummary => {
      const staged = stagePluginScheduledJobs(pluginId, manifest, registrations);
      let overlayChanged = false;
      if (apply) {
        if (staged.healthyJobs.size === 0) {
          overlayChanged = this.jobsByPlugin.delete(pluginId);
        } else {
          this.jobsByPlugin.set(pluginId, staged.healthyJobs);
          overlayChanged = true;
        }
      }
      return {
        hasDeclaredContributions: staged.declaredCount > 0,
        hasActiveContributions: staged.healthyJobs.size > 0,
        hasErrors: staged.diagnostics.length > 0,
        overlayChanged,
        diagnostics: staged.diagnostics,
      };
    };

    return {
      attachContext(ctx) {
        ctx.registerScheduledJob = (id: unknown, handler: unknown) => {
          registrations.push({ id, handler });
        };
      },
      preflight: () => summarize(false),
      activate: () => summarize(true),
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
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]> {
    const requested = requirements?.[this.type];
    if (requested === undefined) return Promise.resolve([]);
    const targetIds = new Set(requested);
    return Promise.resolve(
      records
        .filter(record => (record.manifest.contributions.scheduledJobs ?? []).some(entry => targetIds.has(entry.id)))
        .map(record => record.id),
    );
  }

  createExecutor(
    pluginManager: PluginManager,
    bindings: { readonly repo: Repo; readonly fileStore: FileStore },
  ): PluginScheduledJobExecutor {
    return async (pluginId, jobId, invocation) => {
      await pluginManager.withPluginLease(
        { [this.type]: [jobId] },
        () => bindings,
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
            ...createPluginStorage(pluginId),
          });
        },
      );
    };
  }

  getHandlerForTesting(pluginId: string, jobId: string): PluginScheduledJobHandler | null {
    return this.jobsByPlugin.get(pluginId)?.get(jobId) ?? null;
  }
}
