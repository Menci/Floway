import { i18n } from '../i18n';
import {
  getWebPluginClientState,
  type WebPluginClientState,
} from './client-state';
import type {
  StagedPluginLocales,
  WebPluginContributionDriver,
} from './contribution-driver';
import type {
  PluginDiagnosticItem,
  PluginServerStatus,
} from '@floway-dev/gateway-plugins-shared';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import {
  upstreamWebRegistry,
  type AnyUpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { refreshTranslations } from '@floway-dev/web-i18n';

export type DegradedUpstreamWebFactory = (
  kind: UpstreamKind,
  displayName: string,
  diagnostics: readonly PluginDiagnosticItem[],
) => AnyUpstreamWebRegistration;

export type UpstreamSectionWrapperFactory = (
  pluginId: string,
  sha256: string,
  registration: AnyUpstreamWebRegistration,
) => AnyUpstreamWebRegistration;

interface AppliedLocaleOverlay {
  readonly bundle: Readonly<Record<string, unknown>>;
  readonly overwrite: boolean;
}

interface TrackedUpstreamPluginState {
  readonly kinds: readonly string[];
  readonly declaredKinds: readonly string[];
  readonly degradedKinds: readonly string[];
  readonly appliedLocales: Map<string, AppliedLocaleOverlay>;
}

let degradedFactory: DegradedUpstreamWebFactory | null = null;
let sectionWrapperFactory: UpstreamSectionWrapperFactory | null = null;

// Built-in `upstreamVendors.<kind>` snapshots keyed by language -> kind.
// `null` records that no built-in bundle existed before a plugin created it.
const baselineLocales = new Map<string, Map<string, Record<string, unknown> | null>>();
const trackedByPlugin = new Map<string, TrackedUpstreamPluginState>();
const declaredServerStatusByKind = new Map<string, PluginServerStatus>();

export const setDegradedUpstreamWebFactory = (factory: DegradedUpstreamWebFactory): void => {
  degradedFactory = factory;
};

export const setUpstreamSectionWrapperFactory = (factory: UpstreamSectionWrapperFactory): void => {
  sectionWrapperFactory = factory;
};

const wrapRegistration = (
  pluginId: string,
  sha256: string,
  registration: AnyUpstreamWebRegistration,
): AnyUpstreamWebRegistration => {
  if (sectionWrapperFactory === null) {
    throw new Error(
      'Upstream section wrapper factory is not initialized. Import web/app/src/upstreams before syncing web plugins.',
    );
  }
  return sectionWrapperFactory(pluginId, sha256, registration);
};

const createDegradedRegistration = (
  kind: UpstreamKind,
  displayName: string,
  diagnostics: readonly PluginDiagnosticItem[],
): AnyUpstreamWebRegistration => {
  if (degradedFactory === null) {
    throw new Error(
      'Degraded upstream web registration factory is not initialized. Import web/app/src/upstreams before syncing web plugins.',
    );
  }
  return degradedFactory(kind, displayName, diagnostics);
};

const snapshotBaselineOnce = (language: string, kind: string): void => {
  let byKind = baselineLocales.get(language);
  if (byKind === undefined) {
    byKind = new Map();
    baselineLocales.set(language, byKind);
  }
  if (byKind.has(kind)) return;

  const existing: unknown = i18n.getResource(language, 'translation', `upstreamVendors.${kind}`);
  if (existing !== undefined && existing !== null && typeof existing === 'object' && !Array.isArray(existing)) {
    byKind.set(kind, structuredClone(existing as Record<string, unknown>));
  } else {
    byKind.set(kind, null);
  }
};

const applyLocaleToKinds = (
  language: string,
  kinds: readonly string[],
  bundle: Readonly<Record<string, unknown>>,
  overwrite: boolean,
): void => {
  for (const kind of kinds) {
    snapshotBaselineOnce(language, kind);
    i18n.addResourceBundle(
      language,
      'translation',
      { upstreamVendors: { [kind]: structuredClone(bundle) } },
      true,
      overwrite,
    );
  }
};

const restoreLocaleKind = (language: string, kind: string): boolean => {
  const byKind = baselineLocales.get(language);
  if (byKind === undefined || !byKind.has(kind)) return false;
  const baseline = byKind.get(kind)!;
  const translation = i18n.getResourceBundle(language, 'translation') as
    | { upstreamVendors?: Record<string, unknown> }
    | undefined;
  if (translation?.upstreamVendors === undefined) return false;

  if (baseline === null) {
    if (!Object.hasOwn(translation.upstreamVendors, kind)) return false;
    delete translation.upstreamVendors[kind];
    return true;
  }

  translation.upstreamVendors[kind] = structuredClone(baseline);
  return true;
};

const findOtherLocaleOwner = (
  excludedPluginId: string,
  kind: string,
  language: string,
): AppliedLocaleOverlay | null => {
  const activeOwner = upstreamWebRegistry.getPluginOwner(kind);
  if (activeOwner !== null && activeOwner !== excludedPluginId) {
    const ownerOverlay = trackedByPlugin.get(activeOwner)?.appliedLocales.get(language);
    if (ownerOverlay !== undefined) return ownerOverlay;
  }
  return null;
};

const revertPluginLocales = (pluginId: string, refresh = true): boolean => {
  const previous = trackedByPlugin.get(pluginId);
  if (previous === undefined || previous.appliedLocales.size === 0) return false;

  let changed = false;
  for (const language of previous.appliedLocales.keys()) {
    for (const kind of previous.kinds) {
      if (restoreLocaleKind(language, kind)) {
        changed = true;
      }
      const remainingOwner = findOtherLocaleOwner(pluginId, kind, language);
      if (remainingOwner !== null) {
        applyLocaleToKinds(language, [kind], remainingOwner.bundle, remainingOwner.overwrite);
        changed = true;
      } else {
        const byKind = baselineLocales.get(language);
        byKind?.delete(kind);
        if (byKind?.size === 0) {
          baselineLocales.delete(language);
        }
      }
    }
  }

  if (changed && refresh) {
    refreshTranslations();
  }
  return changed;
};

const clearDegradedKinds = (kinds: readonly string[]): void => {
  for (const kind of kinds) {
    upstreamWebRegistry.clearDegradedFallback(kind);
  }
};

const recordDeclaredServerStatus = (
  kinds: readonly string[],
  serverStatus: PluginServerStatus,
): void => {
  for (const kind of kinds) {
    declaredServerStatusByKind.set(kind, serverStatus);
  }
};

const clearDeclaredServerStatus = (pluginId: string, kinds: readonly string[]): void => {
  for (const kind of kinds) {
    let stillDeclared = false;
    for (const [otherId, otherState] of trackedByPlugin) {
      if (otherId === pluginId) continue;
      if (otherState.declaredKinds.includes(kind) || otherState.kinds.includes(kind)) {
        stillDeclared = true;
        break;
      }
    }
    if (!stillDeclared) {
      declaredServerStatusByKind.delete(kind);
    }
  }
};

const isServerStatusHealthy = (status: PluginServerStatus): boolean =>
  status === 'active' || status === 'standby';

export const isPluginKindServerAvailable = (
  kind: string,
  state: WebPluginClientState = getWebPluginClientState(),
): boolean => {
  const pluginOwner = upstreamWebRegistry.getPluginOwner(kind);
  if (pluginOwner !== null) {
    const entry = state.plugins[pluginOwner];
    if (entry === undefined) return true;
    if (isServerStatusHealthy(entry.serverStatus)) return true;
    return upstreamWebRegistry.isBuiltin(kind) && entry.serverStatus === 'not-provided';
  }
  if (upstreamWebRegistry.isBuiltin(kind)) return true;
  const declaredStatus = declaredServerStatusByKind.get(kind);
  return declaredStatus !== undefined && isServerStatusHealthy(declaredStatus);
};

export const upstreamContributionDriver: WebPluginContributionDriver<AnyUpstreamWebRegistration[]> = {
  type: 'upstreams',

  createSetupContext() {
    const staged: AnyUpstreamWebRegistration[] = [];
    return {
      contextMethods: {
        registerUpstream: (registration: AnyUpstreamWebRegistration) => {
          staged.push(registration);
        },
      },
      staged,
    };
  },

  commitPlugin(pluginId, entry, staged, locales: StagedPluginLocales) {
    const previous = trackedByPlugin.get(pluginId);
    if (previous !== undefined) {
      clearDegradedKinds(previous.degradedKinds);
      clearDeclaredServerStatus(pluginId, [...previous.kinds, ...previous.declaredKinds]);
    }

    for (const registration of staged) {
      upstreamWebRegistry.clearDegradedFallback(registration.kind);
    }

    const wrapped = staged.map(registration => wrapRegistration(pluginId, entry.sha256, registration));
    upstreamWebRegistry.setPluginOverlay(pluginId, wrapped);

    // Revert prior locale overlays from an older version of this plugin before
    // applying the new version's staged bundles so removed keys never linger.
    const revertedPreviousLocales = revertPluginLocales(pluginId, false);

    const declaredKinds = (entry.contributions.upstreams ?? []).map(upstream => upstream.kind);
    const activeKinds = staged.length > 0
      ? staged.map(registration => registration.kind)
      : declaredKinds;

    const appliedLocales = new Map<string, AppliedLocaleOverlay>();
    let appliedAny = false;
    for (const localeEntry of locales.entries) {
      if (activeKinds.length > 0) {
        applyLocaleToKinds(localeEntry.language, activeKinds, localeEntry.bundle, localeEntry.overwrite);
        appliedAny = true;
      }
      appliedLocales.set(localeEntry.language, {
        bundle: localeEntry.bundle,
        overwrite: localeEntry.overwrite,
      });
    }
    if (revertedPreviousLocales && !appliedAny) {
      refreshTranslations();
    }

    trackedByPlugin.set(pluginId, {
      kinds: activeKinds,
      declaredKinds,
      degradedKinds: [],
      appliedLocales,
    });
    recordDeclaredServerStatus([...new Set([...declaredKinds, ...activeKinds])], entry.serverStatus);
  },

  clearPlugin(pluginId) {
    const previous = trackedByPlugin.get(pluginId);
    upstreamWebRegistry.clearPluginOverlay(pluginId);
    revertPluginLocales(pluginId);
    if (previous !== undefined) {
      clearDegradedKinds(previous.degradedKinds);
      trackedByPlugin.delete(pluginId);
      clearDeclaredServerStatus(pluginId, [...previous.kinds, ...previous.declaredKinds]);
    }
  },

  markDegraded(pluginId, entry, diagnostics) {
    const declared = entry.contributions.upstreams ?? [];
    const degradedKinds: string[] = [];
    for (const upstream of declared) {
      if (!upstreamWebRegistry.isBuiltin(upstream.kind)) {
        upstreamWebRegistry.setDegradedFallback(
          createDegradedRegistration(upstream.kind, upstream.displayName, diagnostics),
        );
        degradedKinds.push(upstream.kind);
      }
    }
    const declaredKinds = declared.map(upstream => upstream.kind);
    trackedByPlugin.set(pluginId, {
      kinds: [],
      declaredKinds,
      degradedKinds,
      appliedLocales: new Map(),
    });
    recordDeclaredServerStatus(declaredKinds, entry.serverStatus);
  },

  syncMetadata(pluginId, entry) {
    const tracked = trackedByPlugin.get(pluginId);
    const declaredKinds = (entry.contributions.upstreams ?? []).map(upstream => upstream.kind);
    const kinds = tracked ? [...new Set([...tracked.kinds, ...declaredKinds])] : declaredKinds;
    recordDeclaredServerStatus(kinds, entry.serverStatus);
  },

  handleLanguageChange(pluginId, language, bundle, overwrite) {
    const tracked = trackedByPlugin.get(pluginId);
    if (tracked === undefined || tracked.kinds.length === 0) return;
    applyLocaleToKinds(language, tracked.kinds, bundle, overwrite);
    tracked.appliedLocales.set(language, { bundle, overwrite });
  },

  findMissingIds(ids) {
    return ids.filter(kind => !upstreamWebRegistry.has(kind));
  },

  registerUnknownDegradedFallback(kind) {
    if (!upstreamWebRegistry.has(kind)) {
      upstreamWebRegistry.setDegradedFallback(createDegradedRegistration(kind, kind, []));
    }
  },

  resetForTesting() {
    for (const pluginId of [...trackedByPlugin.keys()]) {
      this.clearPlugin(pluginId);
    }
    baselineLocales.clear();
    trackedByPlugin.clear();
    declaredServerStatusByKind.clear();
    upstreamWebRegistry.clearAllPluginStateForTesting();
  },
};
