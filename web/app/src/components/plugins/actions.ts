import { api, callApi } from '../../api/client';
import type { TFunction } from '../../i18n/translation';
import { syncWebPlugins } from '../../plugins/loader';
import { ensurePluginPanelResolved } from '../../plugins/panel-driver';
import { reloadPlugins, usePluginsDataStore } from './data-store';
import { pluginDisplayName } from './format';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import type { useOutcomeToasts } from '@floway-dev/web-ui';

export const syncAndReloadPlugins = async (
  onRefreshError: (error: string) => void,
  beforeReload?: () => Promise<void>,
): Promise<void> => {
  await syncWebPlugins();
  await beforeReload?.();
  const refreshed = await reloadPlugins();
  if (refreshed.error !== null) onRefreshError(refreshed.error);
};

export const togglePluginEnabled = async (
  plugin: PluginRuntimeReport,
  enabled: boolean,
  options: {
    readonly language: string;
    readonly t: TFunction;
    readonly toasts: ReturnType<typeof useOutcomeToasts>;
    readonly onError: (message: string | null) => void;
    readonly preloadPanel?: boolean;
  },
): Promise<void> => {
  options.onError(null);
  const store = usePluginsDataStore.getState();
  store.patchPluginLocal(plugin.id, { enabled });

  const name = pluginDisplayName(plugin, options.language);
  const handle = options.toasts.start(options.t('plugins.toast.toggle.pending', { name }));
  const result = await callApi(() => api.api.plugins[':id'].$patch({
    param: { id: plugin.id },
    json: { enabled },
  }));
  if (result.error) {
    handle.settle();
    store.patchPluginLocal(plugin.id, { enabled: plugin.enabled });
    options.onError(result.error.message);
    return;
  }

  await syncAndReloadPlugins(
    error => {
      usePluginsDataStore.getState().upsertPluginLocal(result.data);
      options.onError(error);
    },
    enabled && options.preloadPanel && result.data.manifest?.contributions.panel !== undefined
      ? () => ensurePluginPanelResolved(plugin.id, { expectedSha256: result.data.sha256 })
      : undefined,
  );
  handle.succeed(options.t(enabled ? 'plugins.toast.toggle.enabled' : 'plugins.toast.toggle.disabled', { name }));
};

export const uninstallPlugin = async (
  plugin: PluginRuntimeReport,
  options: {
    readonly language: string;
    readonly t: TFunction;
    readonly toasts: ReturnType<typeof useOutcomeToasts>;
  },
): Promise<string | null> => {
  const name = pluginDisplayName(plugin, options.language);
  const handle = options.toasts.start(options.t('plugins.toast.uninstall.pending', { name }));
  const result = await callApi(() => api.api.plugins[':id'].$delete({ param: { id: plugin.id } }));
  if (result.error) {
    handle.settle();
    return result.error.message;
  }

  await syncAndReloadPlugins(error => {
    const store = usePluginsDataStore.getState();
    store.removePluginLocal(plugin.id);
    store.setError(error);
  });
  handle.succeed(options.t('plugins.toast.uninstall.success', { name }));
  return null;
};
