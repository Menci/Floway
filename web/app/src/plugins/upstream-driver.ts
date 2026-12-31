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

interface TrackedUpstreamPluginState {
  readonly kinds: readonly string[];
  readonly degradedKinds: readonly string[];
  readonly locales: Map<string, { readonly bundle: Readonly<Record<string, unknown>>; readonly overwrite: boolean }>;
}

export const createUpstreamContributionDriver = (
  deps: UpstreamContributionDriverDeps,
): WebPluginContributionDriver => {
  // Built-in `upstreamVendors.<kind>` snapshots keyed by "${language}\0${kind}".
  // `null` records that no built-in bundle existed before a plugin created it.
  const baselineLocales = new Map<string, Record<string, unknown> | null>();
  const trackedByPlugin = new Map<string, TrackedUpstreamPluginState>();

  const applyLocaleToKinds = (
    language: string,
    kinds: readonly string[],
    bundle: Readonly<Record<string, unknown>>,
    overwrite: boolean,
  ): void => {
    for (const kind of kinds) {
      if (isNamespacedUpstreamKind(kind)) {
        i18n.addResourceBundle(language, upstreamVendorLocaleNamespace(kind), structuredClone(bundle), true, overwrite);
        continue;
      }
      const baselineKey = `${language}\0${kind}`;
      if (!baselineLocales.has(baselineKey)) {
        const existing: unknown = i18n.getResource(language, 'translation', `upstreamVendors.${kind}`);
        baselineLocales.set(
          baselineKey,
          existing !== null && typeof existing === 'object' && !Array.isArray(existing)
            ? structuredClone(existing as Record<string, unknown>)
            : null,
        );
      }
      i18n.addResourceBundle(
        language,
        'translation',
        { upstreamVendors: { [kind]: structuredClone(bundle) } },
        true,
        overwrite,
      );
    }
  };

  const revertPluginLocales = (pluginId: string, refresh = true): boolean => {
    const previous = trackedByPlugin.get(pluginId);
    if (previous === undefined || previous.locales.size === 0) return false;

    let changed = false;
    for (const language of previous.locales.keys()) {
      const translation = i18n.getResourceBundle(language, 'translation') as
        | { upstreamVendors?: Record<string, unknown> }
        | undefined;
      for (const kind of previous.kinds) {
        const baselineKey = `${language}\0${kind}`;
        if (isNamespacedUpstreamKind(kind)) {
          const ns = upstreamVendorLocaleNamespace(kind);
          if (i18n.hasResourceBundle(language, ns)) {
            i18n.removeResourceBundle(language, ns);
            changed = true;
          }
        } else if (baselineLocales.has(baselineKey) && translation?.upstreamVendors !== undefined) {
          const baseline = baselineLocales.get(baselineKey)!;
          if (baseline === null) {
            if (Object.hasOwn(translation.upstreamVendors, kind)) {
              delete translation.upstreamVendors[kind];
              changed = true;
            }
          } else {
            translation.upstreamVendors[kind] = structuredClone(baseline);
            changed = true;
          }
        }

        const activeOwner = upstreamWebRegistry.getPluginOwner(kind);
        const remainingOwner = activeOwner !== null && activeOwner !== pluginId
          ? trackedByPlugin.get(activeOwner)?.locales.get(language)
          : undefined;
        if (remainingOwner !== undefined) {
          applyLocaleToKinds(language, [kind], remainingOwner.bundle, remainingOwner.overwrite);
          changed = true;
        } else {
          baselineLocales.delete(baselineKey);
        }
      }
    }

    if (changed && refresh) refreshTranslations();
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
          for (const kind of trackedByPlugin.get(pluginId)?.degradedKinds ?? []) {
            upstreamWebRegistry.clearDegradedFallback(kind);
          }

          for (const { registration } of staged) {
            upstreamWebRegistry.clearDegradedFallback(registration.kind);
          }

          upstreamWebRegistry.setPluginOverlay(
            pluginId,
            staged.map(({ registration, declaredDisplayName }) =>
              deps.wrapRegistration(pluginId, entry.sha256, registration, declaredDisplayName)),
          );

          // Revert prior locale overlays from an older version of this plugin before
          // applying the new version's staged bundles so removed keys never linger.
          const revertedPreviousLocales = revertPluginLocales(pluginId, false);
          const activeKinds = staged.length > 0
            ? staged.map(({ registration }) => registration.kind)
            : [...declaredByKind.keys()];
          if (activeKinds.length > 0) {
            for (const locale of locales) {
              applyLocaleToKinds(locale.language, activeKinds, locale.bundle, locale.overwrite);
            }
          }
          if (revertedPreviousLocales && (activeKinds.length === 0 || locales.length === 0)) {
            refreshTranslations();
          }

          trackedByPlugin.set(pluginId, {
            kinds: activeKinds,
            degradedKinds: [],
            locales: new Map(locales.map(l => [l.language, { bundle: l.bundle, overwrite: l.overwrite }])),
          });
        },
      };
    },

    clearPlugin(pluginId) {
      const previous = trackedByPlugin.get(pluginId);
      upstreamWebRegistry.clearPluginOverlay(pluginId);
      revertPluginLocales(pluginId);
      if (previous !== undefined) {
        for (const kind of previous.degradedKinds) {
          upstreamWebRegistry.clearDegradedFallback(kind);
        }
        trackedByPlugin.delete(pluginId);
      }
    },

    markDegraded(pluginId, entry, diagnostics) {
      const degradedKinds: string[] = [];
      for (const upstream of entry.contributions.upstreams ?? []) {
        if (!upstreamWebRegistry.isBuiltin(upstream.kind)) {
          upstreamWebRegistry.setDegradedFallback(
            deps.createDegradedRegistration(upstream.kind, upstream.displayName, diagnostics),
          );
          degradedKinds.push(upstream.kind);
        }
      }
      trackedByPlugin.set(pluginId, { kinds: [], degradedKinds, locales: new Map() });
    },

    handleLanguageChange(pluginId, language, bundle, overwrite) {
      const tracked = trackedByPlugin.get(pluginId)!;
      if (tracked.kinds.length === 0) return;
      applyLocaleToKinds(language, tracked.kinds, bundle, overwrite);
      tracked.locales.set(language, { bundle, overwrite });
    },

    hasContributions: entry => (entry.contributions.upstreams?.length ?? 0) > 0,
    declaresAnyId: (entry, ids) => (entry.contributions.upstreams ?? []).some(upstream => ids.has(upstream.kind)),
    findMissingIds: ids => ids.filter(kind => !upstreamWebRegistry.has(kind)),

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
