import { i18n } from '../i18n';
import type {
  StagedPluginLocaleEntry,
  WebPluginContributionDriver,
} from './contribution-driver';
import type {
  PluginDiagnosticItem,
  PluginLocalizedText,
} from '@floway-dev/gateway-plugins-shared';
import {
  isNamespacedUpstreamKind,
  type UpstreamKind,
} from '@floway-dev/upstream-shared';
import {
  upstreamVendorLocaleNamespace,
  upstreamWebRegistry,
  type AnyUpstreamWebRegistration,
} from '@floway-dev/upstream-web';
import { refreshTranslations } from '@floway-dev/web-i18n';

export interface UpstreamContributionDriverDeps {
  readonly createDegradedRegistration: (
    kind: UpstreamKind,
    displayName: PluginLocalizedText,
    diagnostics: readonly PluginDiagnosticItem[],
  ) => AnyUpstreamWebRegistration;
  readonly wrapRegistration: (
    pluginId: string,
    sha256: string,
    registration: AnyUpstreamWebRegistration,
    declaredDisplayName: PluginLocalizedText,
  ) => AnyUpstreamWebRegistration;
}

interface AppliedLocaleOverlay {
  readonly bundle: Readonly<Record<string, unknown>>;
  readonly overwrite: boolean;
}

interface TrackedUpstreamPluginState {
  readonly kinds: readonly string[];
  readonly degradedKinds: readonly string[];
  readonly appliedLocales: Map<string, AppliedLocaleOverlay>;
}

const clearDegradedKinds = (kinds: readonly string[]): void => {
  for (const kind of kinds) {
    upstreamWebRegistry.clearDegradedFallback(kind);
  }
};

export const createUpstreamContributionDriver = (
  deps: UpstreamContributionDriverDeps,
): WebPluginContributionDriver => {
  // Built-in `upstreamVendors.<kind>` snapshots keyed by language -> kind.
  // `null` records that no built-in bundle existed before a plugin created it.
  const baselineLocales = new Map<string, Map<string, Record<string, unknown> | null>>();
  const trackedByPlugin = new Map<string, TrackedUpstreamPluginState>();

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
      if (isNamespacedUpstreamKind(kind)) {
        i18n.addResourceBundle(
          language,
          upstreamVendorLocaleNamespace(kind),
          structuredClone(bundle),
          true,
          overwrite,
        );
        continue;
      }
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
    if (isNamespacedUpstreamKind(kind)) {
      const ns = upstreamVendorLocaleNamespace(kind);
      if (!i18n.hasResourceBundle(language, ns)) return false;
      i18n.removeResourceBundle(language, ns);
      return true;
    }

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

  const driver: WebPluginContributionDriver = {
    type: 'upstreams',
    syncPolicy: 'eager',

    createSetupSession(pluginId, entry) {
      const declaredByKind = new Map(
        (entry.contributions.upstreams ?? []).map(upstream => [upstream.kind, upstream]),
      );
      const staged: Array<{
        readonly registration: AnyUpstreamWebRegistration;
        readonly declaredDisplayName: PluginLocalizedText;
      }> = [];
      return {
        contextMethods: {
          registerUpstream: (registration: AnyUpstreamWebRegistration) => {
            const declared = declaredByKind.get(registration.kind);
            if (declared === undefined) {
              throw new Error(
                `Plugin "${pluginId}" registered upstream kind "${registration.kind}" which is not declared in manifest.json contributions.upstreams.`,
              );
            }
            if (declared.overridesBuiltin === true && !upstreamWebRegistry.isBuiltin(registration.kind)) {
              throw new Error(
                `Upstream "${registration.kind}" declared overridesBuiltin: true, but Floway has no built-in upstream with that kind.`,
              );
            }
            staged.push({ registration, declaredDisplayName: declared.displayName });
          },
        },
        commit(locales: readonly StagedPluginLocaleEntry[]) {
          const previous = trackedByPlugin.get(pluginId);
          if (previous !== undefined) {
            clearDegradedKinds(previous.degradedKinds);
          }

          for (const { registration } of staged) {
            upstreamWebRegistry.clearDegradedFallback(registration.kind);
          }

          const wrapped = staged.map(({ registration, declaredDisplayName }) =>
            deps.wrapRegistration(pluginId, entry.sha256, registration, declaredDisplayName));
          upstreamWebRegistry.setPluginOverlay(pluginId, wrapped);

          // Revert prior locale overlays from an older version of this plugin before
          // applying the new version's staged bundles so removed keys never linger.
          const revertedPreviousLocales = revertPluginLocales(pluginId, false);

          const declaredKinds = (entry.contributions.upstreams ?? []).map(upstream => upstream.kind);
          const activeKinds = staged.length > 0
            ? staged.map(({ registration }) => registration.kind)
            : declaredKinds;

          const appliedLocales = new Map<string, AppliedLocaleOverlay>();
          let appliedAny = false;
          for (const localeEntry of locales) {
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
            degradedKinds: [],
            appliedLocales,
          });
        },
      };
    },

    clearPlugin(pluginId) {
      const previous = trackedByPlugin.get(pluginId);
      upstreamWebRegistry.clearPluginOverlay(pluginId);
      revertPluginLocales(pluginId);
      if (previous !== undefined) {
        clearDegradedKinds(previous.degradedKinds);
        trackedByPlugin.delete(pluginId);
      }
    },

    markDegraded(pluginId, entry, diagnostics) {
      const declared = entry.contributions.upstreams ?? [];
      const degradedKinds: string[] = [];
      for (const upstream of declared) {
        if (!upstreamWebRegistry.isBuiltin(upstream.kind)) {
          upstreamWebRegistry.setDegradedFallback(
            deps.createDegradedRegistration(upstream.kind, upstream.displayName, diagnostics),
          );
          degradedKinds.push(upstream.kind);
        }
      }
      trackedByPlugin.set(pluginId, {
        kinds: [],
        degradedKinds,
        appliedLocales: new Map(),
      });
    },

    handleLanguageChange(pluginId, language, bundle, overwrite) {
      const tracked = trackedByPlugin.get(pluginId)!;
      if (tracked.kinds.length === 0) return;
      applyLocaleToKinds(language, tracked.kinds, bundle, overwrite);
      tracked.appliedLocales.set(language, { bundle, overwrite });
    },

    hasContributions(entry) {
      return (entry.contributions.upstreams?.length ?? 0) > 0;
    },

    declaresAnyId(entry, ids) {
      return (entry.contributions.upstreams ?? []).some(upstream => ids.has(upstream.kind));
    },

    findMissingIds(ids) {
      return ids.filter(kind => !upstreamWebRegistry.has(kind));
    },

    registerUnknownDegradedFallback(kind) {
      if (!upstreamWebRegistry.has(kind)) {
        upstreamWebRegistry.setDegradedFallback(deps.createDegradedRegistration(kind, kind, []));
      }
    },

    resetForTesting() {
      for (const pluginId of [...trackedByPlugin.keys()]) {
        driver.clearPlugin(pluginId);
      }
      baselineLocales.clear();
      trackedByPlugin.clear();
      upstreamWebRegistry.clearAllPluginStateForTesting();
    },
  };

  return driver;
};
