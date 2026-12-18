import { useRef, useState, type ChangeEvent } from 'react';

import { api, callApi } from '../api/client';
import {
  downloadPluginArchive,
  reloadPlugins,
  usePluginsDataStore,
} from '../components/plugins/data-store';
import { PluginInstallDialog, type StagedPluginUpload } from '../components/plugins/install-dialog';
import { PluginsList } from '../components/plugins/list';
import { archiveUploadOptions } from '../components/plugins/status';
import { useTranslation } from '../i18n/translation';
import { syncWebPlugins } from '../plugins/loader';
import { requireDashboardAdmin } from './guards';
import {
  PLUGIN_ARCHIVE_EXTENSION,
  type PluginRuntimeReport,
} from '@floway-dev/gateway-plugins-shared';
import { errorMessage } from '@floway-dev/web-lib';
import {
  EmptyStateLine,
  OutcomeMessageBar,
  PageHeader,
  Panel,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle } = fluentComponents;

export async function clientLoader() {
  await requireDashboardAdmin();
  return null;
}

export default function DashboardAdminPlugins() {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const supported = usePluginsDataStore(state => state.supported);
  const plugins = usePluginsDataStore(state => state.plugins);
  const pageError = usePluginsDataStore(state => state.error);
  const setPageError = usePluginsDataStore(state => state.setError);
  const patchPluginLocal = usePluginsDataStore(state => state.patchPluginLocal);
  const upsertPluginLocal = usePluginsDataStore(state => state.upsertPluginLocal);
  const removePluginLocal = usePluginsDataStore(state => state.removePluginLocal);

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stagedUpload, setStagedUpload] = useState<StagedPluginUpload | null>(null);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const installInputRef = useRef<HTMLInputElement>(null);

  const markBusy = (id: string, busy: boolean) => {
    setBusyIds(current => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const existingForStaged = stagedUpload?.phase === 'ready' && plugins !== null
    ? plugins.find(item => item.id === stagedUpload.report.id) ?? null
    : null;

  const openInstallPicker = () => {
    installInputRef.current?.click();
  };

  const handleInstallFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setPageError(null);
    setCommitError(null);
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch (error) {
      setStagedUpload({ phase: 'error', fileName: file.name, error: errorMessage(error) });
      return;
    }

    setStagedUpload({ phase: 'validating', fileName: file.name });

    const result = await callApi(() => api.api.plugins.validate.$post(undefined, archiveUploadOptions(bytes)));
    if (result.error) {
      setStagedUpload({ phase: 'error', fileName: file.name, error: result.error.message });
      return;
    }

    setStagedUpload({ phase: 'ready', fileName: file.name, bytes, report: result.data });
  };

  const handleCommitInstall = async () => {
    if (stagedUpload?.phase !== 'ready' || committing) return;
    setCommitting(true);
    setCommitError(null);

    const isUpdate = existingForStaged !== null;
    const handle = toasts.start(t(
      isUpdate ? 'plugins.install.toast.updatePending' : 'plugins.install.toast.pending',
      { name: stagedUpload.report.name },
    ));
    const result = isUpdate
      ? await callApi(() => api.api.plugins[':id'].$put(
          { param: { id: stagedUpload.report.id } },
          archiveUploadOptions(stagedUpload.bytes),
        ))
      : await callApi(() => api.api.plugins.$post(
          undefined,
          archiveUploadOptions(stagedUpload.bytes),
        ));

    if (result.error) {
      handle.settle();
      setCommitError(result.error.message);
      setCommitting(false);
      return;
    }

    setStagedUpload(null);
    await syncWebPlugins();
    const refreshed = await reloadPlugins();
    if (refreshed.error !== null) {
      upsertPluginLocal(result.data);
      setPageError(refreshed.error);
    }
    setCommitting(false);
    handle.succeed(t(
      isUpdate ? 'plugins.install.toast.updateSuccess' : 'plugins.install.toast.success',
      { name: result.data.name },
    ));
  };

  const handleToggleEnabled = async (plugin: PluginRuntimeReport, enabled: boolean) => {
    if (busyIds.has(plugin.id)) return;
    markBusy(plugin.id, true);
    setPageError(null);
    patchPluginLocal(plugin.id, { enabled });
    const handle = toasts.start(t('plugins.toast.toggle.pending', { name: plugin.name }));
    const result = await callApi(() => api.api.plugins[':id'].$patch({
      param: { id: plugin.id },
      json: { enabled },
    }));
    if (result.error) {
      handle.settle();
      markBusy(plugin.id, false);
      patchPluginLocal(plugin.id, { enabled: plugin.enabled });
      setPageError(result.error.message);
      return;
    }
    await syncWebPlugins();
    const refreshed = await reloadPlugins();
    markBusy(plugin.id, false);
    if (refreshed.error !== null) {
      upsertPluginLocal(result.data);
      setPageError(refreshed.error);
    }
    handle.succeed(t(enabled ? 'plugins.toast.toggle.enabled' : 'plugins.toast.toggle.disabled', { name: plugin.name }));
  };

  const handleDownload = async (plugin: PluginRuntimeReport) => {
    setPageError(null);
    const error = await downloadPluginArchive(plugin);
    if (error !== null) {
      setPageError(error);
    }
  };

  const handleUninstall = async (plugin: PluginRuntimeReport): Promise<string | null> => {
    markBusy(plugin.id, true);
    const handle = toasts.start(t('plugins.toast.uninstall.pending', { name: plugin.name }));
    const result = await callApi(() => api.api.plugins[':id'].$delete({ param: { id: plugin.id } }));
    if (result.error) {
      markBusy(plugin.id, false);
      handle.settle();
      return result.error.message;
    }
    await syncWebPlugins();
    const refreshed = await reloadPlugins();
    markBusy(plugin.id, false);
    if (refreshed.error !== null) {
      removePluginLocal(plugin.id);
      setPageError(refreshed.error);
    }
    handle.succeed(t('plugins.toast.uninstall.success', { name: plugin.name }));
    return null;
  };

  return (
    <section className="grid gap-3 min-w-0 max-w-[960px]">
      <PageHeader title={t('plugins.title')} />

      {pageError && (
        <OutcomeMessageBar onDismiss={() => setPageError(null)}>{pageError}</OutcomeMessageBar>
      )}

      {supported === false && (
        <MessageBar intent="info">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.unsupported.title')}</MessageBarTitle>
            <InlineMarkdown>{t('plugins.unsupported.description')}</InlineMarkdown>
          </MessageBarBody>
        </MessageBar>
      )}

      {plugins === null ? (
        <Panel>
          <EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine>
        </Panel>
      ) : (
        <PluginsList
          busyIds={busyIds}
          installBusy={committing || stagedUpload?.phase === 'validating'}
          onDownload={handleDownload}
          onInstallClick={openInstallPicker}
          onToggleEnabled={handleToggleEnabled}
          onUninstall={handleUninstall}
          plugins={plugins}
          supported={supported === true}
        />
      )}

      <input
        accept={PLUGIN_ARCHIVE_EXTENSION}
        className="hidden"
        data-plugin-install-input=""
        onChange={event => void handleInstallFileSelect(event)}
        ref={installInputRef}
        type="file"
      />

      <PluginInstallDialog
        commitError={commitError}
        committing={committing}
        existingPlugin={existingForStaged}
        onChooseAnother={openInstallPicker}
        onClose={() => {
          setStagedUpload(null);
          setCommitError(null);
        }}
        onCommit={() => void handleCommitInstall()}
        onDismissCommitError={() => setCommitError(null)}
        staged={stagedUpload}
        supported={supported === true}
      />
    </section>
  );
}
