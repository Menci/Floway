import {
  modelsCatalogRegistry,
  type ModelsCatalogFormatter,
  type ModelsCatalogTransform,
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
  PluginModelsCatalogContributionEntry,
  PluginServerContext,
  PluginUsageRef,
} from '@floway-dev/gateway-plugins-shared';

const setupError = (message: string, detail?: string): PluginDiagnosticItem => ({
  side: 'server',
  severity: 'error',
  code: 'SETUP_THROW',
  message,
  ...(detail !== undefined ? { detail } : {}),
});

const isValidTransform = (value: unknown): value is ModelsCatalogTransform =>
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
  readonly kindLabel: 'transform' | 'formatter';
  readonly manifestPath: 'transforms' | 'formatters';
  readonly registerMethod: 'registerModelsTransform' | 'registerModelsFormatter';
  readonly declaredEntries: readonly PluginModelsCatalogContributionEntry[];
  readonly registrations: readonly RawContributionCall[];
  readonly isValidHandler: (value: unknown) => value is THandler;
  readonly invalidHandlerMessage: (id: string) => string;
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
  transformCalls: readonly RawContributionCall[],
  formatterCalls: readonly RawContributionCall[],
) => {
  const declaredTransforms = manifest.contributions.modelsCatalog?.transforms ?? [];
  const declaredFormatters = manifest.contributions.modelsCatalog?.formatters ?? [];

  const transforms = stageEntries({
    pluginId,
    kindLabel: 'transform',
    manifestPath: 'transforms',
    registerMethod: 'registerModelsTransform',
    declaredEntries: declaredTransforms,
    registrations: transformCalls,
    isValidHandler: isValidTransform,
    invalidHandlerMessage: id => `Models catalog transform "${id}" must be a function.`,
    buildEntry: (id, order, transform) => ({ id, order, transform }),
  });

  const formatters = stageEntries({
    pluginId,
    kindLabel: 'formatter',
    manifestPath: 'formatters',
    registerMethod: 'registerModelsFormatter',
    declaredEntries: declaredFormatters,
    registrations: formatterCalls,
    isValidHandler: isValidFormatter,
    invalidHandlerMessage: id =>
      `Models catalog formatter "${id}" must be an object with match(ctx) and format(entries, ctx) functions.`,
    buildEntry: (id, order, formatter) => ({ id, order, formatter }),
  });

  return {
    declaredCount: declaredTransforms.length + declaredFormatters.length,
    healthyTransforms: transforms.healthy,
    healthyFormatters: formatters.healthy,
    diagnostics: [...transforms.diagnostics, ...formatters.diagnostics],
  };
};

export class ModelsCatalogPluginDriver implements PluginContributionDriver<unknown> {
  readonly type = 'modelsCatalog' as const;

  async inspectUsage(): Promise<ReadonlyMap<string, readonly PluginUsageRef[]>> {
    return new Map();
  }

  validateUpdate(): ContributionUpdateValidationResult {
    return { ok: true };
  }

  createSetupSession(pluginId: string, manifest: PluginManifest): ContributionSetupSession {
    const transformCalls: RawContributionCall[] = [];
    const formatterCalls: RawContributionCall[] = [];
    let storage: Pick<PluginServerContext, 'kv' | 'files'> | null = null;

    return {
      attachContext(ctx) {
        storage = { kv: ctx.kv, files: ctx.files };
        ctx.registerModelsTransform = (id: unknown, transform: unknown) => {
          transformCalls.push({ id, handler: transform });
        };
        ctx.registerModelsFormatter = (id: unknown, formatter: unknown) => {
          formatterCalls.push({ id, handler: formatter });
        };
      },
      preflight(): ContributionActivationSummary {
        const staged = stagePluginModelsCatalog(pluginId, manifest, transformCalls, formatterCalls);
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyTransforms.length + staged.healthyFormatters.length > 0,
          hasErrors: staged.diagnostics.some(item => item.severity === 'error'),
          overlayChanged: false,
          diagnostics: staged.diagnostics,
        };
      },
      activate(): ContributionActivationSummary {
        if (storage === null) {
          throw new Error(`ModelsCatalogPluginDriver session for "${pluginId}" activated without attachContext()`);
        }
        const staged = stagePluginModelsCatalog(pluginId, manifest, transformCalls, formatterCalls);
        const overlayChanged = modelsCatalogRegistry.setPluginOverlay(pluginId, {
          kv: storage.kv,
          files: storage.files,
          transforms: staged.healthyTransforms,
          formatters: staged.healthyFormatters,
        });
        return {
          hasDeclaredContributions: staged.declaredCount > 0,
          hasActiveContributions: staged.healthyTransforms.length + staged.healthyFormatters.length > 0,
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

  async resolveMatchingPluginIds(
    records: readonly PluginManifestEntry[],
    _repo: unknown,
    requirements?: PluginLeaseRequirements,
  ): Promise<readonly string[]> {
    if (requirements !== undefined) {
      const requested = requirements[this.type];
      if (requested === undefined || requested.length === 0) return [];
      if (!requested.includes('*')) {
        throw new Error(`Unsupported modelsCatalog lease requirement: ${requested.join(', ')}`);
      }
    }
    return records
      .filter(record => record.manifest.contributions.modelsCatalog !== undefined)
      .map(record => record.id);
  }
}
