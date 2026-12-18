import type {
  ExtensionPointActivationInput,
  ExtensionPointActivationResult,
  ExtensionPointDriver,
  ExtensionPointUpgradeValidationResult,
} from './types.ts';
import { rebuildCompiledDataPlane } from '@floway-dev/gateway-data-plane';
import type {
  PluginBrokenContribution,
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

const safeRebuildDataPlane = (): void => {
  if (upstreamRegistry.list().length === 0) return;
  rebuildCompiledDataPlane();
};

export class UpstreamExtensionPointDriver implements ExtensionPointDriver {
  readonly type = 'upstreams';

  constructor(private readonly controlPlaneRegistry: UpstreamControlPlaneRegistry) {}

  async inspectUsage(
    manifest: PluginManifest,
    repo: Pick<Repo, 'upstreams'>,
  ): Promise<readonly PluginUsageRef[]> {
    const declared = manifest.contributions.upstreams ?? [];
    // Built-in kinds fall back cleanly to the host's built-in registration
    // when an overriding plugin is disabled or uninstalled, so they never
    // block uninstall or upgrade.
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
    _oldManifest: PluginManifest,
    newManifest: PluginManifest,
    usage: readonly PluginUsageRef[],
  ): ExtensionPointUpgradeValidationResult {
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

  activatePlugin(input: ExtensionPointActivationInput): ExtensionPointActivationResult {
    const { pluginId, manifest, contributions, dryRun = false } = input;
    const declaredUpstreams = manifest.contributions.upstreams ?? [];
    const declaredByKind = new Map(declaredUpstreams.map(entry => [entry.kind, entry]));
    const overridesBuiltins = declaredUpstreams
      .map(entry => entry.kind)
      .filter(kind => upstreamRegistry.isBuiltin(kind));

    const diagnostics: PluginDiagnosticItem[] = [];
    const brokenContributions: PluginBrokenContribution[] = [];
    const healthyRuntimeRegs: UpstreamRegistration[] = [];
    const healthyCpRegs: AnyUpstreamControlPlaneRegistration[] = [];
    const seenKinds = new Set<string>();

    for (const rawReg of contributions.upstreams) {
      if (!isValidRegistrationShape(rawReg)) {
        const candidateKind = typeof (rawReg as { kind?: unknown } | null)?.kind === 'string'
          ? (rawReg as { kind: string }).kind
          : '<unknown>';
        const reason = `Upstream registration "${candidateKind}" does not implement the required control-plane/runtime contract.`;
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'SETUP_THROW',
          message: reason,
          detail: candidateKind,
        });
        brokenContributions.push({
          kind: 'upstream',
          upstreamKind: candidateKind,
          displayName: declaredByKind.get(candidateKind)?.displayName ?? candidateKind,
          reason,
        });
        continue;
      }

      const kind = rawReg.kind;
      const declared = declaredByKind.get(kind);
      const displayName = declared?.displayName ?? kind;

      if (declared === undefined) {
        const reason = `Plugin "${pluginId}" registered upstream kind "${kind}" which is not declared in manifest.json contributions.upstreams.`;
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'SETUP_THROW',
          message: reason,
          detail: kind,
        });
        brokenContributions.push({
          kind: 'upstream',
          upstreamKind: kind,
          displayName,
          reason,
        });
        continue;
      }

      if (seenKinds.has(kind)) {
        const reason = `Plugin "${pluginId}" registered duplicate upstream kind "${kind}".`;
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'SETUP_THROW',
          message: reason,
          detail: kind,
        });
        continue;
      }
      seenKinds.add(kind);

      const runtimeOwner = upstreamRegistry.getPluginOwner(kind);
      const cpOwner = this.controlPlaneRegistry.getPluginOwner(kind);
      const conflictingOwner = (runtimeOwner !== null && runtimeOwner !== pluginId)
        ? runtimeOwner
        : (cpOwner !== null && cpOwner !== pluginId ? cpOwner : null);
      if (conflictingOwner !== null) {
        const reason = `Upstream kind "${kind}" is already registered by active plugin "${conflictingOwner}".`;
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'SETUP_THROW',
          message: reason,
          detail: conflictingOwner,
        });
        brokenContributions.push({
          kind: 'upstream',
          upstreamKind: kind,
          displayName,
          reason,
        });
        continue;
      }

      // Smoke-test blueprint serialization before admitting the registration.
      try {
        const blueprint = rawReg.serializeBlueprint(buildSmokeBlueprintBase(rawReg.runtime)) as { kind?: unknown } | null;
        if (typeof blueprint !== 'object' || blueprint === null || blueprint.kind !== kind) {
          throw new Error(`serializeBlueprint() must return an object with kind="${kind}"`);
        }
      } catch (error) {
        const reason = `Upstream "${kind}" serializeBlueprint() failed: ${errorMessage(error)}`;
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'SETUP_THROW',
          message: reason,
          detail: errorMessage(error),
        });
        brokenContributions.push({
          kind: 'upstream',
          upstreamKind: kind,
          displayName,
          reason,
        });
        continue;
      }

      // Per-ProtocolOp isolated compile() preflight: keep healthy ops active
      // while omitting broken ops with precise diagnostics.
      const healthyPipelines: Record<string, unknown> = {};
      const failedOps: string[] = [];
      let declaredOpCount = 0;
      let healthyOpCount = 0;

      for (const [op, pipeline] of Object.entries(rawReg.runtime.pipelines)) {
        if (pipeline === undefined) continue;
        declaredOpCount += 1;

        if (!Object.hasOwn(PROTOCOL_OPS, op)) {
          const message = `Upstream "${kind}" declared unknown protocol op "${op}".`;
          diagnostics.push({
            side: 'server',
            severity: 'error',
            code: 'PIPELINE_COMPILE_FAILED',
            message,
            detail: op,
          });
          failedOps.push(op);
          continue;
        }

        try {
          // eslint-disable-next-line pipeline/compile-allowlist -- Static preflight of untrusted plugin pipelines before committing them to upstreamRegistry for single-point compilation in compiled.ts.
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

      // Smoke-test custom control-plane routes; if they fail, omit routes
      // while keeping data-plane pipelines and CRUD serialization healthy.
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
          diagnostics.push({
            side: 'server',
            severity: 'error',
            code: 'CONTROL_PLANE_ROUTES_FAILED',
            message: `Upstream "${kind}" control-plane routes failed initialization: ${detail}`,
            detail,
          });
          brokenContributions.push({
            kind: 'upstream',
            upstreamKind: kind,
            displayName,
            reason: `Control-plane routes failed and were omitted: ${detail}`,
          });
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
      const reason = `Plugin "${pluginId}" declared upstream "${declared.kind}" in manifest.json but did not register it during setup().`;
      diagnostics.push({
        side: 'server',
        severity: 'error',
        code: 'SETUP_THROW',
        message: reason,
        detail: declared.kind,
      });
      brokenContributions.push({
        kind: 'upstream',
        upstreamKind: declared.kind,
        displayName: declared.displayName,
        reason,
      });
    }

    if (!dryRun) {
      try {
        upstreamRegistry.setPluginOverlay(pluginId, healthyRuntimeRegs);
        this.controlPlaneRegistry.setPluginOverlay(pluginId, healthyCpRegs);
        safeRebuildDataPlane();
      } catch (error) {
        upstreamRegistry.clearPluginOverlay(pluginId);
        this.controlPlaneRegistry.clearPluginOverlay(pluginId);
        try {
          safeRebuildDataPlane();
        } catch {
          // Previously active CompiledDataPlane snapshot remains live if
          // rebuild cannot complete.
        }
        const detail = errorMessage(error);
        diagnostics.push({
          side: 'server',
          severity: 'error',
          code: 'PIPELINE_COMPILE_FAILED',
          message: `Failed to compile gateway data-plane with plugin "${pluginId}": ${detail}`,
          detail,
        });
        for (const reg of healthyCpRegs) {
          brokenContributions.push({
            kind: 'upstream',
            upstreamKind: reg.kind,
            displayName: declaredByKind.get(reg.kind)?.displayName ?? reg.kind,
            reason: `Gateway data-plane compilation failed: ${detail}`,
          });
        }
        return {
          declaredCount: declaredUpstreams.length,
          activeCount: 0,
          overridesBuiltins,
          brokenContributions,
          diagnostics,
        };
      }
    }

    return {
      declaredCount: declaredUpstreams.length,
      activeCount: healthyCpRegs.length,
      overridesBuiltins,
      brokenContributions,
      diagnostics,
    };
  }

  deactivatePlugin(pluginId: string): void {
    upstreamRegistry.clearPluginOverlay(pluginId);
    this.controlPlaneRegistry.clearPluginOverlay(pluginId);
    safeRebuildDataPlane();
  }
}
