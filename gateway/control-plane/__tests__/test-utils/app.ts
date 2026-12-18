import { createControlPlaneApp } from '../../src/index.ts';
import {
  serializeUpstreamBlueprint,
  serializeUpstreamFull,
  serializeUpstreamRedacted,
} from '../../src/upstreams/serialize.ts';
import { refreshModels } from '@floway-dev/gateway-catalog';
import {
  getPluginManager,
  initPluginManager,
  PluginManager,
  type ContributionActivationSummary,
  type ContributionSetupSession,
  type PluginContributionDriver,
  type PluginManifestEntry,
} from '@floway-dev/gateway-plugins';
import {
  createHostImport,
  type PluginManifest,
  type PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';
import type { Repo } from '@floway-dev/gateway-repo';
import { createAppTestHarness } from '@floway-dev/gateway-runtime/testing';
import {
  upstreamRegistry,
  type UpstreamKind,
  type UpstreamModelConfig,
  type UpstreamRecord,
} from '@floway-dev/upstream';
import { installMockUpstreamRegistrations } from '@floway-dev/upstream/testing';
import {
  createUpstreamControlPlaneRegistry,
  type AnyUpstreamControlPlaneRegistration,
  type UpstreamControlPlaneRegistry,
} from '@floway-dev/upstream-control-plane';
import { createMockControlPlaneRegistrations } from '@floway-dev/upstream-control-plane/testing';

export * from '@floway-dev/gateway-runtime/testing';

const createTestUpstreamPluginDriver = (
  controlPlaneRegistry: UpstreamControlPlaneRegistry,
): PluginContributionDriver<Pick<Repo, 'upstreams'>> => ({
  type: 'upstreams',
  async inspectUsage(manifests, repo) {
    const usage = new Map<string, PluginUsageRef[]>();
    const ownersByKind = new Map<string, string[]>();
    for (const [pluginId, manifest] of manifests) {
      usage.set(pluginId, []);
      for (const entry of manifest.contributions.upstreams ?? []) {
        if (upstreamRegistry.isBuiltin(entry.kind)) continue;
        let owners = ownersByKind.get(entry.kind);
        if (owners === undefined) {
          owners = [];
          ownersByKind.set(entry.kind, owners);
        }
        owners.push(pluginId);
      }
    }
    if (ownersByKind.size === 0) return usage;
    for (const upstream of await repo.upstreams.listMeta()) {
      const owners = ownersByKind.get(upstream.kind);
      if (owners === undefined) continue;
      const ref: PluginUsageRef = {
        contributionType: 'upstream',
        contributionId: upstream.kind,
        resourceId: upstream.id,
        resourceName: upstream.name,
      };
      for (const pluginId of owners) {
        usage.get(pluginId)!.push(ref);
      }
    }
    return usage;
  },
  validateUpdate(_previousManifest: PluginManifest, nextManifest: PluginManifest, usage: readonly PluginUsageRef[]) {
    const nextKinds = new Set((nextManifest.contributions.upstreams ?? []).map(entry => entry.kind));
    const orphaned = usage.filter(ref => ref.contributionType === 'upstream' && !nextKinds.has(ref.contributionId));
    return orphaned.length === 0
      ? { ok: true }
      : { ok: false, error: 'Update removes upstream kind(s) still in use', inUse: orphaned };
  },
  createSetupSession(pluginId, manifest): ContributionSetupSession {
    const registrations: AnyUpstreamControlPlaneRegistration[] = [];
    const declaredCount = manifest.contributions.upstreams?.length ?? 0;
    let summary: ContributionActivationSummary = {
      hasDeclaredContributions: declaredCount > 0,
      hasActiveContributions: false,
      hasErrors: false,
      overlayChanged: false,
      diagnostics: [],
    };
    return {
      get hasDeclaredContributions() { return summary.hasDeclaredContributions; },
      get hasActiveContributions() { return summary.hasActiveContributions; },
      get hasErrors() { return summary.hasErrors; },
      get diagnostics() { return summary.diagnostics; },
      attachContext(ctx) {
        ctx.registerUpstream = (reg: AnyUpstreamControlPlaneRegistration) => {
          registrations.push(reg);
        };
      },
      preflight() {
        summary = {
          hasDeclaredContributions: declaredCount > 0,
          hasActiveContributions: registrations.length > 0,
          hasErrors: false,
          overlayChanged: false,
          diagnostics: [],
        };
        return summary;
      },
      activate() {
        const runtimeChanged = upstreamRegistry.setPluginOverlay(pluginId, registrations.map(reg => reg.runtime));
        const cpChanged = controlPlaneRegistry.setPluginOverlay(pluginId, registrations);
        summary = {
          hasDeclaredContributions: declaredCount > 0,
          hasActiveContributions: registrations.length > 0,
          hasErrors: false,
          overlayChanged: runtimeChanged || cpChanged,
          diagnostics: [],
        };
        return summary;
      },
    };
  },
  deactivate(pluginId) {
    const runtimeChanged = upstreamRegistry.clearPluginOverlay(pluginId);
    const cpChanged = controlPlaneRegistry.clearPluginOverlay(pluginId);
    return runtimeChanged || cpChanged;
  },
  commitChanges() {},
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
  },
});

const TEST_UPSTREAM_REGISTRATIONS = createMockControlPlaneRegistrations();

export const testUpstreamRegistry = createUpstreamControlPlaneRegistry(TEST_UPSTREAM_REGISTRATIONS);
export const testPluginManager = new PluginManager(
  [createTestUpstreamPluginDriver(testUpstreamRegistry)],
  { hostImport: createHostImport({}) },
);
initPluginManager(testPluginManager);

export const installTestUpstreamRegistrations = () =>
  installMockUpstreamRegistrations(TEST_UPSTREAM_REGISTRATIONS.map(registration => registration.runtime));

export const upstreamRecordToJson = (
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
) => serializeUpstreamRedacted(testUpstreamRegistry, upstream, manualModels);

export const upstreamRecordToFullJson = (
  upstream: UpstreamRecord,
  manualModels: readonly UpstreamModelConfig[] = [],
) => serializeUpstreamFull(testUpstreamRegistry, upstream, manualModels);

export const blueprintUpstreamRecord = (kind: UpstreamKind) =>
  serializeUpstreamBlueprint(testUpstreamRegistry, kind);

const harness = createAppTestHarness({
  app: createControlPlaneApp(testUpstreamRegistry, testPluginManager),
  installDefaultMocks: false,
  onReset: () => {
    installTestUpstreamRegistrations();
    getPluginManager().resetForTesting();
  },
  refreshUpstreamModels: refreshModels,
});

export const { requestApp, requestAppWithWarmModels, setupAppTest } = harness;
