import type {
  ModelsCatalogContribution,
  ModelsCatalogEntry,
  ModelsCatalogFormatter,
  ModelsCatalogRequestContext,
  ModelsCatalogTransform,
  PublicModel,
} from './contracts.ts';
import type { PluginServerContext } from '@floway-dev/plugin-contracts';
import { isRecord } from '@floway-dev/upstream-shared';

interface ModelsCatalogTransformRegistration {
  readonly id: string;
  readonly order: number;
  readonly transform: ModelsCatalogTransform;
}

interface ModelsCatalogFormatterRegistration {
  readonly id: string;
  readonly order: number;
  readonly formatter: ModelsCatalogFormatter;
}

interface ModelsCatalogTransformEntry extends ModelsCatalogTransformRegistration {
  readonly pluginContext: PluginServerContext;
}

interface ModelsCatalogFormatterEntry extends ModelsCatalogFormatterRegistration {
  readonly pluginContext: PluginServerContext;
}

interface ModelsCatalogPluginOverlay extends Pick<PluginServerContext, 'kv' | 'files'> {
  readonly transforms: readonly ModelsCatalogTransformRegistration[];
  readonly formatters: readonly ModelsCatalogFormatterRegistration[];
}

export type ModelsCatalogRequestContextFactory = (
  pluginContext: PluginServerContext,
) => ModelsCatalogRequestContext;

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const compareEntries = <T extends { readonly order: number; readonly id: string }>(left: T, right: T): number =>
  left.order < right.order
    ? -1
    : left.order > right.order
      ? 1
      : compareCodeUnits(left.id, right.id);

const createContributionChannel = <TEntry extends { readonly id: string; readonly order: number }>() => {
  const byPlugin = new Map<string, readonly TEntry[]>();
  let sorted: readonly TEntry[] = [];

  const rebuild = (): void => {
    const entries: TEntry[] = [];
    for (const pluginEntries of byPlugin.values()) entries.push(...pluginEntries);
    entries.sort(compareEntries);
    sorted = entries;
  };

  const clear = (pluginId: string): boolean => {
    if (!byPlugin.delete(pluginId)) return false;
    rebuild();
    return true;
  };

  return {
    list: (): readonly TEntry[] => sorted,
    replace(pluginId: string, entries: readonly TEntry[]): boolean {
      if (entries.length === 0) return clear(pluginId);
      byPlugin.set(pluginId, entries);
      rebuild();
      return true;
    },
    clear,
    reset(): void {
      byPlugin.clear();
      sorted = [];
    },
  };
};

const transformChannel = createContributionChannel<ModelsCatalogTransformEntry>();
const formatterChannel = createContributionChannel<ModelsCatalogFormatterEntry>();

export const modelsCatalogRegistry = {
  setPluginOverlay(pluginId: string, overlay: ModelsCatalogPluginOverlay): boolean {
    const pluginContext: PluginServerContext = {
      pluginId,
      kv: overlay.kv,
      files: overlay.files,
    };
    const transformsChanged = transformChannel.replace(
      pluginId,
      overlay.transforms.map(entry => ({ ...entry, pluginContext })),
    );
    const formattersChanged = formatterChannel.replace(
      pluginId,
      overlay.formatters.map(entry => ({ ...entry, pluginContext })),
    );
    return transformsChanged || formattersChanged;
  },
  clearPluginOverlay(pluginId: string): boolean {
    const transformsChanged = transformChannel.clear(pluginId);
    const formattersChanged = formatterChannel.clear(pluginId);
    return transformsChanged || formattersChanged;
  },
};

export const listModelsCatalogTransformsForTesting = (): readonly ModelsCatalogTransformEntry[] =>
  transformChannel.list();

export const listModelsCatalogFormattersForTesting = (): readonly ModelsCatalogFormatterEntry[] =>
  formatterChannel.list();

export const resetModelsCatalogRegistryForTesting = (): void => {
  transformChannel.reset();
  formatterChannel.reset();
};

const isValidPublicModel = (value: unknown): value is PublicModel =>
  isRecord(value)
  && typeof value.id === 'string'
  && value.id.length > 0
  && value.object === 'model'
  && value.type === 'model'
  && typeof value.display_name === 'string'
  && typeof value.kind === 'string'
  && isRecord(value.limits)
  && isRecord(value.endpoints)
  && isRecord(value.opaqueBlobCompatibilityScope)
  && typeof value.opaqueBlobCompatibilityScope.bindToUpstream === 'boolean';

const isValidCatalogContribution = (value: unknown): value is ModelsCatalogContribution =>
  isRecord(value)
  && isRecord(value.upstream)
  && typeof value.upstream.id === 'string'
  && typeof value.upstream.kind === 'string'
  && typeof value.upstream.name === 'string'
  && typeof value.upstream.hue === 'number'
  && isRecord(value.model)
  && typeof value.model.id === 'string'
  && typeof value.model.upstreamModelId === 'string'
  && typeof value.model.kind === 'string'
  && isRecord(value.model.limits)
  && isRecord(value.model.endpoints)
  && isRecord(value.model.options)
  && isRecord(value.model.opaqueBlobCompatibilityScope)
  && typeof value.model.opaqueBlobCompatibilityScope.bindToUpstream === 'boolean';

const isValidCatalogEntry = (value: unknown): value is ModelsCatalogEntry => {
  if (!isRecord(value) || !isValidPublicModel(value.model) || !Array.isArray(value.contributions)) {
    return false;
  }
  for (const contribution of value.contributions) {
    if (!isValidCatalogContribution(contribution)) return false;
  }
  return true;
};

const freezeCatalogContribution = (contribution: ModelsCatalogContribution): void => {
  if (!Object.isFrozen(contribution.upstream)) Object.freeze(contribution.upstream);
  if (!Object.isFrozen(contribution.model)) Object.freeze(contribution.model);
  if (!Object.isFrozen(contribution)) Object.freeze(contribution);
};

const freezeCatalogEntry = (entry: ModelsCatalogEntry): void => {
  if (!Object.isFrozen(entry.model)) Object.freeze(entry.model);
  for (const contribution of entry.contributions) freezeCatalogContribution(contribution);
  if (!Object.isFrozen(entry.contributions)) Object.freeze(entry.contributions);
  if (!Object.isFrozen(entry)) Object.freeze(entry);
};

const freezeCatalogEntries = (
  entries: readonly ModelsCatalogEntry[],
): readonly ModelsCatalogEntry[] => {
  for (const entry of entries) freezeCatalogEntry(entry);
  return Object.isFrozen(entries) ? entries : Object.freeze([...entries]);
};

export const matchPluginModelsCatalogFormatter = (
  createRequestContext: ModelsCatalogRequestContextFactory,
): ((entries: readonly ModelsCatalogEntry[]) => Promise<Response>) | undefined => {
  for (const entry of formatterChannel.list()) {
    const matched: unknown = entry.formatter.match(createRequestContext(entry.pluginContext));
    if (typeof matched !== 'boolean') {
      throw new Error(`Models catalog formatter "${entry.id}" match() must return a boolean`);
    }
    if (matched) {
      return async entries => {
        const response = await entry.formatter.format(
          freezeCatalogEntries(entries),
          createRequestContext(entry.pluginContext),
        );
        if (!(response instanceof Response)) {
          throw new Error(`Models catalog formatter "${entry.id}" must return a Response`);
        }
        return response;
      };
    }
  }
  return undefined;
};

export const applyModelsCatalogTransforms = async (
  entries: readonly ModelsCatalogEntry[],
  createRequestContext: ModelsCatalogRequestContextFactory,
): Promise<readonly ModelsCatalogEntry[]> => {
  const transforms = transformChannel.list();
  if (transforms.length === 0) return entries;
  let current = freezeCatalogEntries(entries);
  for (const entry of transforms) {
    const next: unknown = await entry.transform(current, createRequestContext(entry.pluginContext));
    if (!Array.isArray(next)) {
      throw new Error(`Models catalog transform "${entry.id}" must return an array of ModelsCatalogEntry`);
    }
    for (let index = 0; index < next.length; index += 1) {
      if (!isValidCatalogEntry(next[index])) {
        throw new Error(`Models catalog transform "${entry.id}" returned an invalid ModelsCatalogEntry at index ${index}`);
      }
    }
    current = freezeCatalogEntries(next as readonly ModelsCatalogEntry[]);
  }
  return current;
};
