import { api, callApi } from '../../api/client';
import type { TFunction } from '../../i18n/translation';
import { syncWebPlugins } from '../../plugins/loader';
import { downloadPluginArchive } from './archive-io';
import { reloadPlugins, usePluginsDataStore } from './data-store';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import type { useOutcomeToasts } from '@floway-dev/web-ui';

export interface PluginActionContext {
  readonly isBusy: (pluginId: string) => boolean;
  readonly setBusy: (pluginId: string, busy: boolean) => void;
  readonly onError: (message: string | null) => void;
  readonly onStoreError?: (message: string | null) => void;
  readonly t: TFunction;
  readonly toasts: ReturnType<typeof useOutcomeToasts>;
}

export type UninstallPluginOutcome =
  | { readonly status: 'ok' }
  | { readonly status: 'busy' }
  | { readonly status: 'error'; readonly error: string };

export const togglePluginEnabled = async (
  plugin: PluginRuntimeReport,
  enabled: boolean,
  ctx: PluginActionContext,
): Promise<void> => {
  if (ctx.isBusy(plugin.id)) return;
  ctx.setBusy(plugin.id, true);
  ctx.onError(null);
  const store = usePluginsDataStore.getState();
  store.patchPluginLocal(plugin.id, { enabled });

  const handle = ctx.toasts.start(ctx.t('plugins.toast.toggle.pending', { name: plugin.name }));
  const result = await callApi(() => api.api.plugins[':id'].$patch({
    param: { id: plugin.id },
    json: { enabled },
  }));
  if (result.error) {
    handle.settle();
    store.patchPluginLocal(plugin.id, { enabled: plugin.enabled });
    ctx.onError(result.error.message);
    ctx.setBusy(plugin.id, false);
    return;
  }

  await syncWebPlugins();
  const refreshed = await reloadPlugins();
  if (refreshed.error !== null) {
    usePluginsDataStore.getState().upsertPluginLocal(result.data);
    ctx.onError(refreshed.error);
  }
  ctx.setBusy(plugin.id, false);
  handle.succeed(ctx.t(
    enabled ? 'plugins.toast.toggle.enabled' : 'plugins.toast.toggle.disabled',
    { name: plugin.name },
  ));
};

export const uninstallPlugin = async (
  plugin: PluginRuntimeReport,
  ctx: PluginActionContext,
): Promise<UninstallPluginOutcome> => {
  if (ctx.isBusy(plugin.id)) return { status: 'busy' };
  ctx.setBusy(plugin.id, true);

  const handle = ctx.toasts.start(ctx.t('plugins.toast.uninstall.pending', { name: plugin.name }));
  const result = await callApi(() => api.api.plugins[':id'].$delete({ param: { id: plugin.id } }));
  if (result.error) {
    handle.settle();
    ctx.setBusy(plugin.id, false);
    return { status: 'error', error: result.error.message };
  }

  await syncWebPlugins();
  const refreshed = await reloadPlugins();
  if (refreshed.error !== null) {
    usePluginsDataStore.getState().removePluginLocal(plugin.id);
    (ctx.onStoreError ?? ctx.onError)(refreshed.error);
  }
  ctx.setBusy(plugin.id, false);
  handle.succeed(ctx.t('plugins.toast.uninstall.success', { name: plugin.name }));
  return { status: 'ok' };
};

export const downloadPlugin = async (
  plugin: PluginRuntimeReport,
  ctx: PluginActionContext,
): Promise<void> => {
  if (ctx.isBusy(plugin.id)) return;
  ctx.setBusy(plugin.id, true);
  ctx.onError(null);
  try {
    const error = await downloadPluginArchive(plugin);
    if (error !== null) {
      ctx.onError(error);
    }
  } finally {
    ctx.setBusy(plugin.id, false);
  }
};
