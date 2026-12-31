import {
  pipelineStageRegistry,
  validatePluginPipelineStagesForDataPlane,
  type PluginPipelineStep,
  type RegisteredPluginPipelineStage,
} from '@floway-dev/gateway-data-plane';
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
  PluginPipelineStageContribution,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

interface RawStageRegistration {
  readonly id: unknown;
  readonly step: unknown;
}

interface StagedSinglePipelineStage {
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly stage?: RegisteredPluginPipelineStage;
}

const stageSinglePipelineStage = (
  pluginId: string,
  raw: RawStageRegistration,
  declaredById: ReadonlyMap<string, PluginPipelineStageContribution>,
  seenIds: Set<string>,
): StagedSinglePipelineStage => {
  if (typeof raw.id !== 'string' || raw.id.length === 0) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered a pipeline stage with an invalid id.`,
      }],
    };
  }

  const { id, step } = raw;
  const declared = declaredById.get(id);
  if (declared === undefined) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered pipeline stage "${id}" which is not declared in manifest.json contributions.pipelineStages.`,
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
        message: `Plugin "${pluginId}" registered duplicate pipeline stage "${id}".`,
        detail: id,
      }],
    };
  }
  seenIds.add(id);

  return {
    diagnostics: [],
    stage: {
      id,
      anchor: declared.anchor,
      ...(declared.routes !== undefined ? { routes: declared.routes } : {}),
      order: declared.order ?? 0,
      step: step as PluginPipelineStep,
    },
  };
};

const stagePluginPipelineStages = (
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly RawStageRegistration[],
) => {
  const declaredStages = manifest.contributions.pipelineStages ?? [];
  const declaredById = new Map(declaredStages.map(entry => [entry.id, entry]));

  const diagnostics: PluginDiagnosticItem[] = [];
  const candidateStages: RegisteredPluginPipelineStage[] = [];
  const seenIds = new Set<string>();

  for (const raw of registrations) {
    const staged = stageSinglePipelineStage(pluginId, raw, declaredById, seenIds);
    diagnostics.push(...staged.diagnostics);
    if (staged.stage !== undefined) {
      candidateStages.push(staged.stage);
    }
  }

  for (const declared of declaredStages) {
    if (seenIds.has(declared.id)) continue;
    diagnostics.push({
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Plugin "${pluginId}" declared pipeline stage "${declared.id}" in manifest.json but did not register it during setup().`,
      detail: declared.id,
    });
  }

  const validation = validatePluginPipelineStagesForDataPlane(pluginId, candidateStages);
  for (const { routeKey, error } of validation.failures) {
    const detail = errorMessage(error);
    diagnostics.push({
      side: 'server',
      severity: 'error',
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      message: `Plugin "${pluginId}" pipeline stages failed compilation on route "${routeKey}": ${detail}`,
      detail,
    });
  }

  return {
    declaredCount: declaredStages.length,
    diagnostics,
    healthyStages: validation.failures.length > 0 ? [] : candidateStages,
    adoptValidation: validation.adopt,
  };
};

export class PipelineStagePluginDriver implements PluginContributionDriver<unknown> {
  readonly type = 'pipelineStages' as const;

  inspectUsage(): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    return Promise.resolve(new Map());
  }

  validateUpdate(): ContributionUpdateValidationResult {
    return { ok: true };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const registrations: RawStageRegistration[] = [];

    return {
      attachContext(ctx) {
        ctx.registerPipelineStage = (id: unknown, step: unknown) => {
          registrations.push({ id, step });
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = stagePluginPipelineStages(pluginId, manifest, registrations);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyStages.length > 0,
          hasErrors: staged.diagnostics.length > 0,
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate(): ContributionActivationSummary {
        const staged = stagePluginPipelineStages(pluginId, manifest, registrations);
        const overlayChanged = pipelineStageRegistry.setPluginOverlay(pluginId, staged.healthyStages);
        if (staged.healthyStages.length > 0) {
          staged.adoptValidation();
        }
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyStages.length > 0,
          hasErrors: staged.diagnostics.length > 0,
          overlayChanged,
          diagnostics: staged.diagnostics,
        };
      },
    };
  }

  deactivate(pluginId: string): boolean {
    return pipelineStageRegistry.clearPluginOverlay(pluginId);
  }

  commitChanges(): void {}

  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: unknown,
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]> {
    let targetRoutes: ReadonlySet<string> | null = null;
    if (requirements !== undefined) {
      const requested = requirements[this.type];
      if (requested === undefined || requested.length === 0) return Promise.resolve([]);
      targetRoutes = new Set(requested);
    }

    const matching: string[] = [];
    for (const record of records) {
      const declared = record.manifest.contributions.pipelineStages;
      if (declared === undefined) continue;
      if (
        targetRoutes === null
        || declared.some(stage =>
          stage.routes === undefined
          || stage.routes.some(route => targetRoutes.has(route)))
      ) {
        matching.push(record.id);
      }
    }
    return Promise.resolve(matching);
  }
}
