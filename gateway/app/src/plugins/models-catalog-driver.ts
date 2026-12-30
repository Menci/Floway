import {
  modelsCatalogRegistry,
  type ModelsCatalogFilter,
  type ModelsCatalogFilterEntry,
  type ModelsCatalogFormatter,
  type ModelsCatalogFormatterEntry,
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
  PluginManifest,
  PluginModelsCatalogContributionEntry,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

const setupError = (message: string, detail?: string): PluginDiagnosticItem => ({
  side: 'server',
  severity: 'error',
  code: 'SETUP_THROW',
  message,
  ...(detail !== undefined ? { detail } : {}),
});

const isValidFilter = (value: unknown): value is ModelsCatalogFilter =>
  typeof value === 'function';

const isValidFormatter = (value: unknown): value is ModelsCatalogFormatter =>
  typeof value === 'object'
  && value !== null
  && typeof (value as { match?: unknown }).match === 'function'
  && typeof (value as { format?: unknown }).format === 'function';

interface RawContributionCall {
  readonly id: unknown;
  readonly handler: unknown;
}

const stageEntries = <THandler, TEntry>(params: {
  readonly pluginId: string;
  readonly kindLabel: 'filter' | 'formatter';
  readonly manifestPath: 'filters' | 'formatters';
  readonly registerMethod: 'registerModelsFilter' | 'registerModelsFormatter';
  readonly declaredEntries: readonly PluginModelsCatalogContributionEntry[];
  readonly registrations: readonly RawContributionCall[];
  readonly isValidHandler: (value: unknown) => value is THandler;
  readonly invalidHandlerMessage: (id: string) => string;
  readonly getActiveOwner: (id: string) => string | null;
  readonly buildEntry: (id: string, order: number, handler: THandler) => TEntry;
}): {
  readonly healthy: readonly TEntry[];
  readonly diagnostics: readonly PluginDiagnosticItem[];
} => {
  const declaredById = new Map(params.declaredEntries.map(entry => [entry.id, entry]));
  const seenIds = new Set<string>();
  const healthy: TEntry[] = [];
  const diagnostics: PluginDiagnosticItem[] = [];

  for (const { id, handler } of params.registrations) {
    if (typeof id !== 'string' || id.length === 0) {
      diagnostics.push(setupError(
        `Plugin "${params.pluginId}" called ${params.registerMethod}() with a non-string or empty id.`,
      ));
      continue;
    }

    const declared = declaredById.get(id);
    if (declared === undefined) {
      diagnostics.push(setupError(
        `Plugin "${params.pluginId}" registered models catalog ${params.kindLabel} "${id}" which is not declared in manifest.json contributions.modelsCatalog.${params.manifestPath}.`,
        id,
      ));
      continue;
    }

    if (seenIds.has(id)) {
      diagnostics.push(setupError(
        `Plugin "${params.pluginId}" registered duplicate models catalog ${params.kindLabel} "${id}".`,
        id,
      ));
      continue;
    }
    seenIds.add(id);

    if (!params.isValidHandler(handler)) {
      diagnostics.push(setupError(params.invalidHandlerMessage(id), id));
      continue;
    }

    const activeOwner = params.getActiveOwner(id);
    if (activeOwner !== null && activeOwner !== params.pluginId) {
      diagnostics.push(setupError(
        `Models catalog ${params.kindLabel} "${id}" is already registered by active plugin "${activeOwner}".`,
        activeOwner,
      ));
      continue;
    }

    healthy.push(params.buildEntry(id, declared.order ?? 0, handler));
  }

  for (const declared of params.declaredEntries) {
    if (seenIds.has(declared.id)) continue;
    diagnostics.push(setupError(
      `Plugin "${params.pluginId}" declared models catalog ${params.kindLabel} "${declared.id}" in manifest.json but did not register it during setup().`,
      declared.id,
    ));
  }

  return { healthy, diagnostics };
};

const stagePluginModelsCatalog = (
  pluginId: string,
  manifest: PluginManifest,
  filterCalls: readonly RawContributionCall[],
  formatterCalls: readonly RawContributionCall[],
) => {
  const declaredFilters = manifest.contributions.modelsCatalog?.filters ?? [];
  const declaredFormatters = manifest.contributions.modelsCatalog?.formatters ?? [];

  const filters = stageEntries<ModelsCatalogFilter, ModelsCatalogFilterEntry>({
    pluginId,
    kindLabel: 'filter',
    manifestPath: 'filters',
    registerMethod: 'registerModelsFilter',
    declaredEntries: declaredFilters,
    registrations: filterCalls,
    isValidHandler: isValidFilter,
    invalidHandlerMessage: id => `Models catalog filter "${id}" must be a function.`,
    getActiveOwner: id => modelsCatalogRegistry.getFilterPluginOwner(id),
    buildEntry: (id, order, filter) => ({ id, order, filter }),
  });

  const formatters = stageEntries<ModelsCatalogFormatter, ModelsCatalogFormatterEntry>({
    pluginId,
    kindLabel: 'formatter',
    manifestPath: 'formatters',
    registerMethod: 'registerModelsFormatter',
    declaredEntries: declaredFormatters,
    registrations: formatterCalls,
    isValidHandler: isValidFormatter,
    invalidHandlerMessage: id =>
      `Models catalog formatter "${id}" must be an object with match(ctx) and format(catalog, ctx) functions.`,
    getActiveOwner: id => modelsCatalogRegistry.getFormatterPluginOwner(id),
    buildEntry: (id, order, formatter) => ({ id, order, formatter }),
  });

  return {
    declaredCount: declaredFilters.length + declaredFormatters.length,
    healthyFilters: filters.healthy,
    healthyFormatters: formatters.healthy,
    diagnostics: [...filters.diagnostics, ...formatters.diagnostics],
  };
};

const hasModelsCatalogDeclarations = (manifest: PluginManifest): boolean =>
  (manifest.contributions.modelsCatalog?.filters?.length ?? 0) > 0
  || (manifest.contributions.modelsCatalog?.formatters?.length ?? 0) > 0;

export class ModelsCatalogPluginDriver implements PluginContributionDriver<unknown> {
  readonly type = 'modelsCatalog' as const;

  inspectUsage(): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    return Promise.resolve(new Map());
  }

  validateUpdate(): ContributionUpdateValidationResult {
    return { ok: true };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const filterCalls: RawContributionCall[] = [];
    const formatterCalls: RawContributionCall[] = [];

    return {
      attachContext(ctx) {
        ctx.registerModelsFilter = (id: unknown, filter: unknown) => {
          filterCalls.push({ id, handler: filter });
        };
        ctx.registerModelsFormatter = (id: unknown, formatter: unknown) => {
          formatterCalls.push({ id, handler: formatter });
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = stagePluginModelsCatalog(pluginId, manifest, filterCalls, formatterCalls);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyFilters.length + staged.healthyFormatters.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate(): ContributionActivationSummary {
        const staged = stagePluginModelsCatalog(pluginId, manifest, filterCalls, formatterCalls);
        const overlayChanged = modelsCatalogRegistry.setPluginOverlay(pluginId, {
          filters: staged.healthyFilters,
          formatters: staged.healthyFormatters,
        });
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyFilters.length + staged.healthyFormatters.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged,
          diagnostics: staged.diagnostics,
        };
      },
    };
  }

  deactivate(pluginId: string): boolean {
    return modelsCatalogRegistry.clearPluginOverlay(pluginId);
  }

  commitChanges(): void {}

  resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: unknown,
    requirements?: Readonly<Record<string, readonly string[]>>,
  ): Promise<readonly string[]> {
    if (requirements === undefined) {
      return Promise.resolve(
        records
          .filter(record => hasModelsCatalogDeclarations(record.manifest))
          .map(record => record.id),
      );
    }

    const requested = requirements[this.type];
    if (requested === undefined || requested.length === 0) {
      return Promise.resolve([]);
    }
    if (requested.includes('*')) {
      return Promise.resolve(
        records
          .filter(record => hasModelsCatalogDeclarations(record.manifest))
          .map(record => record.id),
      );
    }

    const targetIds = new Set(requested);
    return Promise.resolve(
      records
        .filter(record => {
          const catalog = record.manifest.contributions.modelsCatalog;
          return (catalog?.filters ?? []).some(entry => targetIds.has(entry.id))
            || (catalog?.formatters ?? []).some(entry => targetIds.has(entry.id));
        })
        .map(record => record.id),
    );
  }
}
