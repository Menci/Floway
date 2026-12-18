import { z } from 'zod';

import { validateUpstreamPipelineForDataPlane } from '@floway-dev/gateway-data-plane';
import type {
  ContributionActivationSummary,
  ContributionSetupSession,
  ContributionUpdateValidationResult,
  PluginContributionDriver,
  PluginManifestEntry,
} from '@floway-dev/gateway-plugins';
import type {
  PluginBaseContext,
  PluginDiagnosticItem,
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import type { Pipeline } from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  upstreamRegistry,
  type ProtocolOp,
  type UpstreamCatalogMode,
  type UpstreamPipelineMap,
  type UpstreamRegistration,
} from '@floway-dev/upstream';
import type {
  AnyUpstreamControlPlaneRegistration,
  BlueprintUpstreamRecordBase,
  UpstreamControlPlaneRegistry,
  UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';

export interface UpstreamServerPluginContext extends PluginBaseContext {
  readonly registerUpstream: (registration: AnyUpstreamControlPlaneRegistration) => void;
}

export type UpstreamGatewayPipelineValidator = (
  op: ProtocolOp,
  pipeline: Pipeline<any, any, any>,
) => void;

export interface UpstreamPluginDriverOptions {
  readonly onUpstreamsChanged?: () => void;
  readonly validateGatewayPipeline?: UpstreamGatewayPipelineValidator;
}

const VALID_CATALOG_MODES: ReadonlySet<UpstreamCatalogMode> = new Set([
  'remote',
  'local-manual',
  'hybrid',
]);

const SMOKE_ROUTE_DEPS: UpstreamControlPlaneRouteDeps = {
  fullUpstreamActionError: () => Promise.reject(new Error('Route smoke test must not invoke fullUpstreamActionError during setup')),
  saveUpstream: () => Promise.reject(new Error('Route smoke test must not invoke saveUpstream during setup')),
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const buildSmokeBlueprintBase = (runtime: UpstreamRegistration): BlueprintUpstreamRecordBase => ({
  id: '',
  name: '',
  enabled: false,
  usage_refresh_interval_minutes: 0,
  sort_order: 0,
  created_at: '',
  updated_at: '',
  option_overrides: {},
  option_defaults: runtime.defaultOptions,
  disabled_public_model_ids: [],
  proxy_fallback_list: [],
  model_prefix: null,
});

const isConstructibleCreateBodyFields = (
  kind: string,
  createBodyFields: Record<string, unknown>,
): boolean => {
  try {
    const schema = z.object({
      kind: z.literal(kind),
      ...(createBodyFields as z.ZodRawShape),
    });
    // Zod v4 compiles shape entries lazily on first parse; trigger one parse
    // so non-schema fields fail preflight instead of crashing POST /api/upstreams.
    schema.safeParse({});
    return true;
  } catch {
    return false;
  }
};

const isValidRegistrationShape = (value: unknown): value is AnyUpstreamControlPlaneRegistration => {
  if (!isPlainObject(value)) return false;
  const reg = value as Partial<AnyUpstreamControlPlaneRegistration>;
  if (typeof reg.kind !== 'string' || reg.kind.length === 0) return false;
  if (!isPlainObject(reg.runtime)) return false;
  if (reg.runtime.kind !== reg.kind) return false;
  if (
    typeof reg.runtime.catalogMode !== 'string'
    || !VALID_CATALOG_MODES.has(reg.runtime.catalogMode)
  ) {
    return false;
  }
  if (!isPlainObject(reg.runtime.pipelines)) return false;
  if (typeof reg.runtime.getModels !== 'function') return false;
  if (!isPlainObject(reg.runtime.defaultOptions)) return false;
  if (!isPlainObject(reg.createBodyFields)) return false;
  if (!isConstructibleCreateBodyFields(reg.kind, reg.createBodyFields)) return false;
  if (typeof reg.normalizeConfig !== 'function') return false;
  if (typeof reg.serializeRedacted !== 'function') return false;
  if (typeof reg.serializeFull !== 'function') return false;
  if (typeof reg.serializeBlueprint !== 'function') return false;
  return true;
};

const validateBlueprintSmoke = (reg: AnyUpstreamControlPlaneRegistration): PluginDiagnosticItem | null => {
  try {
    const blueprint = reg.serializeBlueprint(buildSmokeBlueprintBase(reg.runtime)) as { kind?: unknown } | null;
    if (typeof blueprint !== 'object' || blueprint === null || blueprint.kind !== reg.kind) {
      throw new Error(`serializeBlueprint() must return an object with kind="${reg.kind}"`);
    }
    return null;
  } catch (error) {
    const detail = errorMessage(error);
    return {
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Upstream "${reg.kind}" serializeBlueprint() failed: ${detail}`,
      detail,
    };
  }
};

interface ValidatedUpstreamPipelines {
  readonly healthyPipelines: UpstreamPipelineMap;
  readonly declaredOpCount: number;
  readonly healthyOpCount: number;
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

// Isolate per-ProtocolOp compile failures so broken ops are omitted while
// healthy ops stay active.
const validateUpstreamPipelines = (
  kind: string,
  pipelines: UpstreamPipelineMap,
  validateGatewayPipeline: UpstreamGatewayPipelineValidator,
): ValidatedUpstreamPipelines => {
  const healthyPipelines: Record<string, unknown> = {};
  const diagnostics: PluginDiagnosticItem[] = [];
  let declaredOpCount = 0;
  let healthyOpCount = 0;

  for (const [op, pipeline] of Object.entries(pipelines)) {
    if (pipeline === undefined) continue;
    declaredOpCount += 1;

    if (!Object.hasOwn(PROTOCOL_OPS, op)) {
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        message: `Upstream "${kind}" declared unknown protocol op "${op}".`,
        detail: op,
      });
      continue;
    }

    try {
      validateGatewayPipeline(op as ProtocolOp, pipeline as Pipeline<any, any, any>);
      healthyPipelines[op as ProtocolOp] = pipeline;
      healthyOpCount += 1;
    } catch (error) {
      const detail = errorMessage(error);
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        message: `Upstream "${kind}" pipeline "${op}" failed compilation: ${detail}`,
        detail,
      });
    }
  }

  return {
    healthyPipelines: healthyPipelines as UpstreamPipelineMap,
    declaredOpCount,
    healthyOpCount,
    diagnostics,
  };
};

// Omit failing custom routes rather than rejecting data-plane pipelines and CRUD.
const validateUpstreamRoutes = (
  kind: string,
  createRoutes: AnyUpstreamControlPlaneRegistration['createRoutes'],
): { readonly includeRoutes: boolean; readonly diagnostic: PluginDiagnosticItem | null } => {
  if (createRoutes === undefined) {
    return { includeRoutes: false, diagnostic: null };
  }
  try {
    const subApp = createRoutes(SMOKE_ROUTE_DEPS);
    if (typeof subApp?.fetch !== 'function') {
      throw new Error('createRoutes() must return a Hono instance');
    }
    return { includeRoutes: true, diagnostic: null };
  } catch (error) {
    const detail = errorMessage(error);
    return {
      includeRoutes: false,
      diagnostic: {
        side: 'server',
        severity: 'error',
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        message: `Upstream "${kind}" control-plane routes failed initialization: ${detail}`,
        detail,
      },
    };
  }
};

interface StagedSingleRegistration {
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly runtime?: UpstreamRegistration;
  readonly controlPlane?: AnyUpstreamControlPlaneRegistration;
}

const stageSingleRegistration = (
  pluginId: string,
  rawReg: unknown,
  declaredKinds: ReadonlySet<string>,
  seenKinds: Set<string>,
  validateGatewayPipeline: UpstreamGatewayPipelineValidator,
): StagedSingleRegistration => {
  if (!isValidRegistrationShape(rawReg)) {
    const candidateKind = typeof (rawReg as { kind?: unknown } | null)?.kind === 'string'
      ? (rawReg as { kind: string }).kind
      : '<unknown>';
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Upstream registration "${candidateKind}" does not implement the required control-plane/runtime contract.`,
        detail: candidateKind,
      }],
    };
  }

  const { kind } = rawReg;
  if (!declaredKinds.has(kind)) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered upstream kind "${kind}" which is not declared in manifest.json contributions.upstreams.`,
        detail: kind,
      }],
    };
  }

  if (seenKinds.has(kind)) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Plugin "${pluginId}" registered duplicate upstream kind "${kind}".`,
        detail: kind,
      }],
    };
  }
  seenKinds.add(kind);

  const activeOwner = upstreamRegistry.getPluginOwner(kind);
  if (activeOwner !== null && activeOwner !== pluginId) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: `Upstream kind "${kind}" is already registered by active plugin "${activeOwner}".`,
        detail: activeOwner,
      }],
    };
  }

  const blueprintDiag = validateBlueprintSmoke(rawReg);
  if (blueprintDiag !== null) {
    return { diagnostics: [blueprintDiag] };
  }

  const pipelineCheck = validateUpstreamPipelines(kind, rawReg.runtime.pipelines, validateGatewayPipeline);
  if (pipelineCheck.declaredOpCount > 0 && pipelineCheck.healthyOpCount === 0) {
    return { diagnostics: pipelineCheck.diagnostics };
  }

  const sanitizedRuntime: UpstreamRegistration = {
    ...rawReg.runtime,
    pipelines: pipelineCheck.healthyPipelines,
  };
  const routesCheck = validateUpstreamRoutes(kind, rawReg.createRoutes);
  const diagnostics: PluginDiagnosticItem[] = [
    ...pipelineCheck.diagnostics,
    ...(routesCheck.diagnostic !== null ? [routesCheck.diagnostic] : []),
  ];

  const { createRoutes: origCreateRoutes, ...restCp } = rawReg;
  const sanitizedCpReg: AnyUpstreamControlPlaneRegistration = routesCheck.includeRoutes && origCreateRoutes !== undefined
    ? { ...restCp, runtime: sanitizedRuntime, createRoutes: origCreateRoutes }
    : { ...restCp, runtime: sanitizedRuntime };

  return {
    diagnostics,
    runtime: sanitizedRuntime,
    controlPlane: sanitizedCpReg,
  };
};

interface StagedPluginUpstreams {
  readonly declaredCount: number;
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly healthyRuntimeRegs: readonly UpstreamRegistration[];
  readonly healthyCpRegs: readonly AnyUpstreamControlPlaneRegistration[];
}

const stagePluginUpstreams = (
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly AnyUpstreamControlPlaneRegistration[],
  validateGatewayPipeline: UpstreamGatewayPipelineValidator,
): StagedPluginUpstreams => {
  const declaredUpstreams = manifest.contributions.upstreams ?? [];
  const declaredKinds = new Set(declaredUpstreams.map(entry => entry.kind));

  const diagnostics: PluginDiagnosticItem[] = [];
  const healthyRuntimeRegs: UpstreamRegistration[] = [];
  const healthyCpRegs: AnyUpstreamControlPlaneRegistration[] = [];
  const seenKinds = new Set<string>();

  for (const rawReg of registrations) {
    const staged = stageSingleRegistration(
      pluginId,
      rawReg,
      declaredKinds,
      seenKinds,
      validateGatewayPipeline,
    );
    diagnostics.push(...staged.diagnostics);
    if (staged.runtime !== undefined && staged.controlPlane !== undefined) {
      healthyRuntimeRegs.push(staged.runtime);
      healthyCpRegs.push(staged.controlPlane);
    }
  }

  for (const declared of declaredUpstreams) {
    if (seenKinds.has(declared.kind)) continue;
    diagnostics.push({
      side: 'server',
      severity: 'error',
      code: 'SETUP_THROW',
      message: `Plugin "${pluginId}" declared upstream "${declared.kind}" in manifest.json but did not register it during setup().`,
      detail: declared.kind,
    });
  }

  return {
    declaredCount: declaredUpstreams.length,
    diagnostics,
    healthyRuntimeRegs,
    healthyCpRegs,
  };
};

export class UpstreamPluginDriver implements PluginContributionDriver<Pick<Repo, 'upstreams'>> {
  readonly type = 'upstreams' as const;
  private readonly onUpstreamsChanged: (() => void) | undefined;
  private readonly validateGatewayPipeline: UpstreamGatewayPipelineValidator;

  constructor(
    private readonly controlPlaneRegistry: UpstreamControlPlaneRegistry,
    options: UpstreamPluginDriverOptions = {},
  ) {
    this.onUpstreamsChanged = options.onUpstreamsChanged;
    this.validateGatewayPipeline = options.validateGatewayPipeline ?? validateUpstreamPipelineForDataPlane;
  }

  async inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usageByPluginId = new Map<string, PluginUsageRef[]>();
    const pluginIdsByKind = new Map<string, string[]>();

    for (const [pluginId, manifest] of manifests) {
      usageByPluginId.set(pluginId, []);
      // Built-in kinds fall back to the host registration when an overriding
      // plugin is disabled or uninstalled, so they never block uninstall/update.
      for (const entry of manifest.contributions.upstreams ?? []) {
        if (upstreamRegistry.isBuiltin(entry.kind)) continue;
        let owners = pluginIdsByKind.get(entry.kind);
        if (owners === undefined) {
          owners = [];
          pluginIdsByKind.set(entry.kind, owners);
        }
        owners.push(pluginId);
      }
    }

    if (pluginIdsByKind.size === 0) return usageByPluginId;

    const upstreams = await repo.upstreams.listMeta();
    for (const upstream of upstreams) {
      const owners = pluginIdsByKind.get(upstream.kind);
      if (owners === undefined) continue;
      const ref: PluginUsageRef = {
        contributionType: 'upstream',
        contributionId: upstream.kind,
        resourceId: upstream.id,
        resourceName: upstream.name,
      };
      for (const pluginId of owners) {
        usageByPluginId.get(pluginId)!.push(ref);
      }
    }

    return usageByPluginId;
  }

  validateUpdate(
    _previousManifest: PluginManifest,
    nextManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ): ContributionUpdateValidationResult {
    const nextKinds = new Set((nextManifest.contributions.upstreams ?? []).map(entry => entry.kind));
    const orphanedUsage = usage.filter(
      ref => ref.contributionType === 'upstream' && !nextKinds.has(ref.contributionId),
    );
    if (orphanedUsage.length === 0) return { ok: true };

    const droppedKinds = [...new Set(orphanedUsage.map(ref => ref.contributionId))];
    return {
      ok: false,
      error: `Update removes upstream kind(s) still in use: ${droppedKinds.join(', ')}`,
      inUse: orphanedUsage,
    };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const registrations: AnyUpstreamControlPlaneRegistration[] = [];
    const validateGatewayPipeline = this.validateGatewayPipeline;
    const controlPlaneRegistry = this.controlPlaneRegistry;

    let summary: ContributionActivationSummary = {
      hasDeclaredContributions: (manifest.contributions.upstreams?.length ?? 0) > 0,
      hasActiveContributions: false,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    };

    const runStage = (): StagedPluginUpstreams =>
      stagePluginUpstreams(pluginId, manifest, registrations, validateGatewayPipeline);

    return {
      get hasDeclaredContributions() {
        return summary.hasDeclaredContributions;
      },
      get hasActiveContributions() {
        return summary.hasActiveContributions;
      },
      get hasErrors() {
        return summary.hasErrors;
      },
      get diagnostics() {
        return summary.diagnostics;
      },
      attachContext(ctx) {
        ctx.registerUpstream = (registration: AnyUpstreamControlPlaneRegistration) => {
          registrations.push(registration);
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = runStage();
        summary = {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyCpRegs.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
        return summary;
      },
      activate(): ContributionActivationSummary {
        const staged = runStage();
        try {
          const runtimeChanged = upstreamRegistry.setPluginOverlay(pluginId, staged.healthyRuntimeRegs);
          const cpChanged = controlPlaneRegistry.setPluginOverlay(pluginId, staged.healthyCpRegs);
          summary = {
            hasDeclaredContributions: staged.declaredCount > 0,
            hasActiveContributions: staged.healthyCpRegs.length > 0,
            hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
            overlayChanged: runtimeChanged || cpChanged,
            diagnostics: staged.diagnostics,
          };
          return summary;
        } catch (error) {
          const runtimeCleared = upstreamRegistry.clearPluginOverlay(pluginId);
          const cpCleared = controlPlaneRegistry.clearPluginOverlay(pluginId);
          const detail = errorMessage(error);
          const diagnostics: PluginDiagnosticItem[] = [
            ...staged.diagnostics,
            {
              side: 'server',
              severity: 'error',
              code: 'SETUP_THROW',
              message: `Failed to activate upstream overlays for plugin "${pluginId}": ${detail}`,
              detail,
            },
          ];
          summary = {
            hasDeclaredContributions: staged.declaredCount > 0,
            hasActiveContributions: false,
            hasErrors: true,
            overlayChanged: runtimeCleared || cpCleared,
            diagnostics,
          };
          return summary;
        }
      },
    };
  }

  deactivate(pluginId: string): boolean {
    const runtimeChanged = upstreamRegistry.clearPluginOverlay(pluginId);
    const cpChanged = this.controlPlaneRegistry.clearPluginOverlay(pluginId);
    return runtimeChanged || cpChanged;
  }

  commitChanges(): void {
    this.onUpstreamsChanged?.();
  }

  async resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    repo: Pick<Repo, 'upstreams'>,
    requirements?: Readonly<Record<string, readonly string[]>>,
  ): Promise<readonly string[]> {
    let targetKinds: ReadonlySet<string>;
    if (requirements !== undefined) {
      const requested = requirements[this.type];
      if (requested === undefined || requested.length === 0) return [];
      targetKinds = new Set(requested);
    } else {
      const upstreams = await repo.upstreams.listMeta();
      if (upstreams.length === 0) return [];
      targetKinds = new Set(upstreams.map(upstream => upstream.kind));
    }

    const matching: string[] = [];
    for (const record of records) {
      const declared = record.manifest.contributions.upstreams ?? [];
      if (declared.some(entry => targetKinds.has(entry.kind))) {
        matching.push(record.id);
      }
    }
    return matching;
  }
}
