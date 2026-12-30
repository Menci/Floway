import { z } from 'zod';

import { createUpstreamBlueprintBase } from '@floway-dev/gateway-control-plane';
import {
  rebuildCompiledDataPlane,
  validateUpstreamPipelineForDataPlane,
} from '@floway-dev/gateway-data-plane';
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
  PluginUpstreamContribution,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import {
  PROTOCOL_OPS,
  upstreamRegistry,
  type ProtocolOp,
  type UpstreamCatalogMode,
  type UpstreamPipelineMap,
  type UpstreamRegistration,
} from '@floway-dev/upstream';
import {
  isRecord,
  upstreamErrorMessage as errorMessage,
  type AnyUpstreamControlPlaneRegistration,
  type UpstreamControlPlaneRegistry,
  type UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';

const VALID_CATALOG_MODES: ReadonlySet<UpstreamCatalogMode> = new Set([
  'remote',
  'local-manual',
  'hybrid',
]);

const SMOKE_ROUTE_DEPS: UpstreamControlPlaneRouteDeps = {
  fullUpstreamActionError: () => Promise.reject(new Error('Route smoke test must not invoke fullUpstreamActionError during setup')),
  listAvailableServerContributions: () => Promise.reject(new Error('Route smoke test must not invoke listAvailableServerContributions during setup')),
  saveUpstream: () => Promise.reject(new Error('Route smoke test must not invoke saveUpstream during setup')),
};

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
  if (!isRecord(value)) return false;
  const reg = value as Partial<AnyUpstreamControlPlaneRegistration>;
  if (typeof reg.kind !== 'string' || reg.kind.length === 0) return false;
  if (!isRecord(reg.runtime)) return false;
  if (reg.runtime.kind !== reg.kind) return false;
  if (
    typeof reg.runtime.catalogMode !== 'string'
    || !VALID_CATALOG_MODES.has(reg.runtime.catalogMode)
  ) {
    return false;
  }
  if (!isRecord(reg.runtime.pipelines)) return false;
  if (typeof reg.runtime.getModels !== 'function') return false;
  if (!isRecord(reg.runtime.defaultOptions)) return false;
  if (!isRecord(reg.createBodyFields)) return false;
  if (!isConstructibleCreateBodyFields(reg.kind, reg.createBodyFields)) return false;
  if (typeof reg.normalizeConfig !== 'function') return false;
  if (typeof reg.serializeRedacted !== 'function') return false;
  if (typeof reg.serializeFull !== 'function') return false;
  if (typeof reg.serializeBlueprint !== 'function') return false;
  return true;
};

const validateBlueprintSmoke = (reg: AnyUpstreamControlPlaneRegistration): PluginDiagnosticItem | null => {
  try {
    const blueprint = reg.serializeBlueprint(createUpstreamBlueprintBase(reg.runtime.defaultOptions)) as { kind?: unknown } | null;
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
      validateUpstreamPipelineForDataPlane(op as ProtocolOp, pipeline);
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

// Omit failing custom routes so data-plane pipelines and CRUD stay active.
const validateUpstreamRoutes = (
  kind: string,
  createRoutes: NonNullable<AnyUpstreamControlPlaneRegistration['createRoutes']>,
): PluginDiagnosticItem | null => {
  try {
    const subApp = createRoutes(SMOKE_ROUTE_DEPS);
    if (typeof subApp?.fetch !== 'function') {
      throw new Error('createRoutes() must return a Hono instance');
    }
    return null;
  } catch (error) {
    const detail = errorMessage(error);
    return {
      side: 'server',
      severity: 'error',
      code: 'CONTRIBUTION_ACTIVATION_FAILED',
      message: `Upstream "${kind}" control-plane routes failed initialization: ${detail}`,
      detail,
    };
  }
};

interface StagedSingleRegistration {
  readonly diagnostics: readonly PluginDiagnosticItem[];
  readonly registration?: AnyUpstreamControlPlaneRegistration;
}

const stageSingleRegistration = (
  pluginId: string,
  rawReg: unknown,
  declaredByKind: ReadonlyMap<string, PluginUpstreamContribution>,
  seenKinds: Set<string>,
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
  const declared = declaredByKind.get(kind);
  if (declared === undefined) {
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

  if (declared.overridesBuiltin === true && !upstreamRegistry.isBuiltin(kind)) {
    return {
      diagnostics: [{
        side: 'server',
        severity: 'error',
        code: 'CONTRIBUTION_ACTIVATION_FAILED',
        message: `Upstream "${kind}" declared overridesBuiltin: true, but Floway has no built-in upstream with that kind.`,
        detail: kind,
      }],
    };
  }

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

  const pipelineCheck = validateUpstreamPipelines(kind, rawReg.runtime.pipelines);
  if (pipelineCheck.declaredOpCount > 0 && pipelineCheck.healthyOpCount === 0) {
    return { diagnostics: pipelineCheck.diagnostics };
  }

  const sanitizedRuntime: UpstreamRegistration = {
    ...rawReg.runtime,
    pipelines: pipelineCheck.healthyPipelines,
  };
  const { createRoutes: origCreateRoutes, ...restCp } = rawReg;
  const routesDiagnostic = origCreateRoutes !== undefined
    ? validateUpstreamRoutes(kind, origCreateRoutes)
    : null;
  const diagnostics: PluginDiagnosticItem[] = [
    ...pipelineCheck.diagnostics,
    ...(routesDiagnostic !== null ? [routesDiagnostic] : []),
  ];

  const registration: AnyUpstreamControlPlaneRegistration = origCreateRoutes !== undefined && routesDiagnostic === null
    ? { ...restCp, runtime: sanitizedRuntime, createRoutes: origCreateRoutes }
    : { ...restCp, runtime: sanitizedRuntime };

  return { diagnostics, registration };
};

const stagePluginUpstreams = (
  pluginId: string,
  manifest: PluginManifest,
  registrations: readonly AnyUpstreamControlPlaneRegistration[],
) => {
  const declaredUpstreams = manifest.contributions.upstreams ?? [];
  const declaredByKind = new Map(declaredUpstreams.map(entry => [entry.kind, entry]));

  const diagnostics: PluginDiagnosticItem[] = [];
  const healthyRegistrations: AnyUpstreamControlPlaneRegistration[] = [];
  const seenKinds = new Set<string>();

  for (const rawReg of registrations) {
    const staged = stageSingleRegistration(pluginId, rawReg, declaredByKind, seenKinds);
    diagnostics.push(...staged.diagnostics);
    if (staged.registration !== undefined) {
      healthyRegistrations.push(staged.registration);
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
    healthyRegistrations,
  };
};

export class UpstreamPluginDriver implements PluginContributionDriver<Pick<Repo, 'upstreams'>> {
  readonly type = 'upstreams' as const;

  constructor(private readonly controlPlaneRegistry: UpstreamControlPlaneRegistry) {}

  listDeclaredContributions(manifest: PluginManifest): readonly PluginContributionDescriptor[] {
    return (manifest.contributions.upstreams ?? []).map(({ kind, displayName }) => ({
      id: kind,
      displayName,
    }));
  }

  async inspectUsage(
    manifests: ReadonlyMap<string, PluginManifest>,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    const usageByPluginId = new Map<string, PluginUsageRef[]>();
    const pluginIdsByKind = new Map<string, string[]>();

    for (const [pluginId, manifest] of manifests) {
      usageByPluginId.set(pluginId, []);
      // Built-in overrides fall back to the host registration when disabled or
      // uninstalled, so built-in kinds skip uninstall/update usage locks.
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
    const controlPlaneRegistry = this.controlPlaneRegistry;

    return {
      attachContext(ctx) {
        ctx.registerUpstream = (registration: AnyUpstreamControlPlaneRegistration) => {
          registrations.push(registration);
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = stagePluginUpstreams(pluginId, manifest, registrations);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyRegistrations.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate(): ContributionActivationSummary {
        const staged = stagePluginUpstreams(pluginId, manifest, registrations);
        const runtimeChanged = upstreamRegistry.setPluginOverlay(
          pluginId,
          staged.healthyRegistrations.map(reg => reg.runtime),
        );
        const cpChanged = controlPlaneRegistry.setPluginOverlay(pluginId, staged.healthyRegistrations);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyRegistrations.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: runtimeChanged || cpChanged,
          diagnostics: staged.diagnostics,
        };
      },
    };
  }

  deactivate(pluginId: string): boolean {
    const runtimeChanged = upstreamRegistry.clearPluginOverlay(pluginId);
    const cpChanged = this.controlPlaneRegistry.clearPluginOverlay(pluginId);
    return runtimeChanged || cpChanged;
  }

  commitChanges(): void {
    rebuildCompiledDataPlane();
  }

  async resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    repo: Pick<Repo, 'upstreams'>,
    requirements?: PluginLeaseRequirements,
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
