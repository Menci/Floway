import { rebuildCompiledDataPlane } from '@floway-dev/gateway-data-plane';
import type {
  PluginBrokenContribution,
  PluginDiagnosticCode,
  PluginDiagnosticItem,
  PluginManifest,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import { compile, type Pipeline } from '@floway-dev/pipeline';
import {
  PROTOCOL_OPS,
  upstreamRegistry,
  type ProtocolOp,
  type UpstreamPipelineMap,
  type UpstreamRegistration,
} from '@floway-dev/upstream';
import type {
  AnyUpstreamControlPlaneRegistration,
  BlueprintUpstreamRecordBase,
  UpstreamControlPlaneRegistry,
  UpstreamControlPlaneRouteDeps,
} from '@floway-dev/upstream-control-plane';

export interface UpstreamActivationResult {
  readonly declaredCount: number;
  readonly activeCount: number;
  readonly overridesBuiltins: readonly string[];
  readonly brokenContributions: readonly PluginBrokenContribution[];
  readonly diagnostics: readonly PluginDiagnosticItem[];
}

export type UpstreamUpgradeValidationResult =
  | { readonly ok: true }
  | {
    readonly ok: false;
    readonly error: string;
    readonly inUse: readonly PluginUsageRef[];
  };

export const computeOverridesBuiltins = (manifest: PluginManifest | null): readonly string[] => {
  if (manifest === null) return [];
  return (manifest.contributions.upstreams ?? [])
    .map(entry => entry.kind)
    .filter(kind => upstreamRegistry.isBuiltin(kind));
};

const errorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const SMOKE_ROUTE_DEPS: UpstreamControlPlaneRouteDeps = {
  fullUpstreamActionError: () => Promise.reject(new Error('Route smoke test must not invoke fullUpstreamActionError during setup')),
  saveUpstream: () => Promise.reject(new Error('Route smoke test must not invoke saveUpstream during setup')),
};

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

const isValidRegistrationShape = (value: unknown): value is AnyUpstreamControlPlaneRegistration => {
  if (typeof value !== 'object' || value === null) return false;
  const reg = value as Partial<AnyUpstreamControlPlaneRegistration>;
  if (typeof reg.kind !== 'string' || reg.kind.length === 0) return false;
  if (typeof reg.runtime !== 'object' || reg.runtime === null) return false;
  if (reg.runtime.kind !== reg.kind) return false;
  if (typeof reg.runtime.pipelines !== 'object' || reg.runtime.pipelines === null) return false;
  if (typeof reg.runtime.getModels !== 'function') return false;
  if (typeof reg.runtime.defaultOptions !== 'object' || reg.runtime.defaultOptions === null) return false;
  if (typeof reg.createBodyFields !== 'object' || reg.createBodyFields === null) return false;
  if (typeof reg.normalizeConfig !== 'function') return false;
  if (typeof reg.serializeRedacted !== 'function') return false;
  if (typeof reg.serializeFull !== 'function') return false;
  if (typeof reg.serializeBlueprint !== 'function') return false;
  return true;
};

interface StagedPluginUpstreams {
  readonly declaredCount: number;
  readonly declaredByKind: ReadonlyMap<string, { readonly kind: string; readonly displayName: string }>;
  readonly overridesBuiltins: readonly string[];
  readonly brokenContributions: PluginBrokenContribution[];
  readonly diagnostics: PluginDiagnosticItem[];
  readonly healthyRuntimeRegs: readonly UpstreamRegistration[];
  readonly healthyCpRegs: readonly AnyUpstreamControlPlaneRegistration[];
}

export class UpstreamPluginDriver {
  constructor(private readonly controlPlaneRegistry: UpstreamControlPlaneRegistry) {}

  async inspectUsage(
    manifest: PluginManifest,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<readonly PluginUsageRef[]> {
    const declared = manifest.contributions.upstreams ?? [];
    // Built-in kinds fall back to the host registration when an overriding
    // plugin is disabled or uninstalled, so they never block uninstall/upgrade.
    const nonBuiltinKinds = new Set(
      declared
        .map(entry => entry.kind)
        .filter(kind => !upstreamRegistry.isBuiltin(kind)),
    );
    if (nonBuiltinKinds.size === 0) return [];

    const upstreams = await repo.upstreams.listMeta();
    return upstreams
      .filter(upstream => nonBuiltinKinds.has(upstream.kind))
      .map(upstream => ({
        kind: 'upstream' as const,
        upstreamId: upstream.id,
        upstreamName: upstream.name,
        upstreamKind: upstream.kind,
      }));
  }

  validateUpgrade(
    newManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ): UpstreamUpgradeValidationResult {
    const nextKinds = new Set((newManifest.contributions.upstreams ?? []).map(entry => entry.kind));
    const orphanedUsage = usage.filter(ref => !nextKinds.has(ref.upstreamKind));
    if (orphanedUsage.length === 0) return { ok: true };

    const droppedKinds = [...new Set(orphanedUsage.map(ref => ref.upstreamKind))];
    return {
      ok: false,
      error: `Upgrade removes upstream kind(s) still in use: ${droppedKinds.join(', ')}`,
      inUse: orphanedUsage,
    };
  }

  preflightPlugin(
    pluginId: string,
    manifest: PluginManifest,
    registrations: readonly AnyUpstreamControlPlaneRegistration[],
  ): UpstreamActivationResult {
    const staged = this.stageContributions(pluginId, manifest, registrations);
    return {
      declaredCount: staged.declaredCount,
      activeCount: staged.healthyCpRegs.length,
      overridesBuiltins: staged.overridesBuiltins,
      brokenContributions: staged.brokenContributions,
      diagnostics: staged.diagnostics,
    };
  }

  activatePlugin(
    pluginId: string,
    manifest: PluginManifest,
    registrations: readonly AnyUpstreamControlPlaneRegistration[],
  ): UpstreamActivationResult {
    const staged = this.stageContributions(pluginId, manifest, registrations);
    try {
      upstreamRegistry.setPluginOverlay(pluginId, staged.healthyRuntimeRegs);
      this.controlPlaneRegistry.setPluginOverlay(pluginId, staged.healthyCpRegs);
      rebuildCompiledDataPlane();
    } catch (error) {
      upstreamRegistry.clearPluginOverlay(pluginId);
      this.controlPlaneRegistry.clearPluginOverlay(pluginId);
      rebuildCompiledDataPlane();

      const detail = errorMessage(error);
      staged.diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'PIPELINE_COMPILE_FAILED',
        message: `Failed to compile gateway data-plane with plugin "${pluginId}": ${detail}`,
        detail,
      });
      for (const reg of staged.healthyCpRegs) {
        staged.brokenContributions.push({
          kind: 'upstream',
          upstreamKind: reg.kind,
          displayName: staged.declaredByKind.get(reg.kind)!.displayName,
          reason: `Gateway data-plane compilation failed: ${detail}`,
        });
      }
      return {
        declaredCount: staged.declaredCount,
        activeCount: 0,
        overridesBuiltins: staged.overridesBuiltins,
        brokenContributions: staged.brokenContributions,
        diagnostics: staged.diagnostics,
      };
    }

    return {
      declaredCount: staged.declaredCount,
      activeCount: staged.healthyCpRegs.length,
      overridesBuiltins: staged.overridesBuiltins,
      brokenContributions: staged.brokenContributions,
      diagnostics: staged.diagnostics,
    };
  }

  deactivatePlugin(pluginId: string): void {
    upstreamRegistry.clearPluginOverlay(pluginId);
    this.controlPlaneRegistry.clearPluginOverlay(pluginId);
    rebuildCompiledDataPlane();
  }

  private stageContributions(
    pluginId: string,
    manifest: PluginManifest,
    registrations: readonly AnyUpstreamControlPlaneRegistration[],
  ): StagedPluginUpstreams {
    const declaredUpstreams = manifest.contributions.upstreams ?? [];
    const declaredByKind = new Map(declaredUpstreams.map(entry => [entry.kind, entry]));
    const overridesBuiltins = computeOverridesBuiltins(manifest);

    const diagnostics: PluginDiagnosticItem[] = [];
    const brokenContributions: PluginBrokenContribution[] = [];
    const healthyRuntimeRegs: UpstreamRegistration[] = [];
    const healthyCpRegs: AnyUpstreamControlPlaneRegistration[] = [];
    const seenKinds = new Set<string>();

    const recordBroken = (
      upstreamKind: string,
      displayName: string,
      code: PluginDiagnosticCode,
      message: string,
      detail: string,
      brokenReason = message,
    ): void => {
      diagnostics.push({ side: 'server', severity: 'error', code, message, detail });
      brokenContributions.push({ kind: 'upstream', upstreamKind, displayName, reason: brokenReason });
    };

    for (const rawReg of registrations) {
      if (!isValidRegistrationShape(rawReg)) {
        const candidateKind = typeof (rawReg as { kind?: unknown } | null)?.kind === 'string'
          ? (rawReg as { kind: string }).kind
          : '<unknown>';
        recordBroken(
          candidateKind,
          declaredByKind.get(candidateKind)?.displayName ?? candidateKind,
          'SETUP_THROW',
          `Upstream registration "${candidateKind}" does not implement the required control-plane/runtime contract.`,
          candidateKind,
        );
        continue;
      }

      const { kind } = rawReg;
      const declared = declaredByKind.get(kind);
      if (declared === undefined) {
        recordBroken(
          kind,
          kind,
          'SETUP_THROW',
          `Plugin "${pluginId}" registered upstream kind "${kind}" which is not declared in manifest.json contributions.upstreams.`,
          kind,
        );
        continue;
      }
      const { displayName } = declared;

      if (seenKinds.has(kind)) {
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'SETUP_THROW',
          message: `Plugin "${pluginId}" registered duplicate upstream kind "${kind}".`,
          detail: kind,
        });
        continue;
      }
      seenKinds.add(kind);

      const activeOwner = upstreamRegistry.getPluginOwner(kind);
      if (activeOwner !== null && activeOwner !== pluginId) {
        recordBroken(
          kind,
          displayName,
          'SETUP_THROW',
          `Upstream kind "${kind}" is already registered by active plugin "${activeOwner}".`,
          activeOwner,
        );
        continue;
      }

      try {
        const blueprint = rawReg.serializeBlueprint(buildSmokeBlueprintBase(rawReg.runtime)) as { kind?: unknown } | null;
        if (typeof blueprint !== 'object' || blueprint === null || blueprint.kind !== kind) {
          throw new Error(`serializeBlueprint() must return an object with kind="${kind}"`);
        }
      } catch (error) {
        const detail = errorMessage(error);
        recordBroken(
          kind,
          displayName,
          'SETUP_THROW',
          `Upstream "${kind}" serializeBlueprint() failed: ${detail}`,
          detail,
        );
        continue;
      }

      // Isolate per-ProtocolOp compile failures so broken ops are omitted
      // while healthy ops stay active.
      const healthyPipelines: Record<string, unknown> = {};
      const failedOps: string[] = [];
      let declaredOpCount = 0;
      let healthyOpCount = 0;

      for (const [op, pipeline] of Object.entries(rawReg.runtime.pipelines)) {
        if (pipeline === undefined) continue;
        declaredOpCount += 1;

        if (!Object.hasOwn(PROTOCOL_OPS, op)) {
          diagnostics.push({
            side: 'server',
            severity: 'error',
            code: 'PIPELINE_COMPILE_FAILED',
            message: `Upstream "${kind}" declared unknown protocol op "${op}".`,
            detail: op,
          });
          failedOps.push(op);
          continue;
        }

        try {
          compile(pipeline as Pipeline<any, any, any>);
          healthyPipelines[op as ProtocolOp] = pipeline;
          healthyOpCount += 1;
        } catch (error) {
          const detail = errorMessage(error);
          diagnostics.push({
            side: 'server',
            severity: 'error',
            code: 'PIPELINE_COMPILE_FAILED',
            message: `Upstream "${kind}" pipeline "${op}" failed compilation: ${detail}`,
            detail,
          });
          failedOps.push(op);
        }
      }

      if (declaredOpCount > 0 && healthyOpCount === 0) {
        brokenContributions.push({
          kind: 'upstream',
          upstreamKind: kind,
          displayName,
          reason: `All declared protocol pipelines failed compilation (${failedOps.join(', ')}).`,
        });
        continue;
      }

      if (failedOps.length > 0) {
        brokenContributions.push({
          kind: 'upstream',
          upstreamKind: kind,
          displayName,
          reason: `Protocol pipeline(s) failed compilation and were omitted: ${failedOps.join(', ')}.`,
        });
      }

      const sanitizedRuntime: UpstreamRegistration = {
        ...rawReg.runtime,
        pipelines: healthyPipelines as UpstreamPipelineMap,
      };

      // Omit failing custom routes rather than rejecting data-plane pipelines and CRUD.
      let includeRoutes = rawReg.createRoutes !== undefined;
      if (rawReg.createRoutes !== undefined) {
        try {
          const subApp = rawReg.createRoutes(SMOKE_ROUTE_DEPS);
          if (typeof subApp?.fetch !== 'function') {
            throw new Error('createRoutes() must return a Hono instance');
          }
        } catch (error) {
          includeRoutes = false;
          const detail = errorMessage(error);
          recordBroken(
            kind,
            displayName,
            'CONTROL_PLANE_ROUTES_FAILED',
            `Upstream "${kind}" control-plane routes failed initialization: ${detail}`,
            detail,
            `Control-plane routes failed and were omitted: ${detail}`,
          );
        }
      }

      const { createRoutes: origCreateRoutes, ...restCp } = rawReg;
      const sanitizedCpReg: AnyUpstreamControlPlaneRegistration = includeRoutes && origCreateRoutes !== undefined
        ? { ...restCp, runtime: sanitizedRuntime, createRoutes: origCreateRoutes }
        : { ...restCp, runtime: sanitizedRuntime };

      healthyRuntimeRegs.push(sanitizedRuntime);
      healthyCpRegs.push(sanitizedCpReg);
    }

    for (const declared of declaredUpstreams) {
      if (seenKinds.has(declared.kind)) continue;
      recordBroken(
        declared.kind,
        declared.displayName,
        'SETUP_THROW',
        `Plugin "${pluginId}" declared upstream "${declared.kind}" in manifest.json but did not register it during setup().`,
        declared.kind,
      );
    }

    return {
      declaredCount: declaredUpstreams.length,
      declaredByKind,
      overridesBuiltins,
      brokenContributions,
      diagnostics,
      healthyRuntimeRegs,
      healthyCpRegs,
    };
  }
}
