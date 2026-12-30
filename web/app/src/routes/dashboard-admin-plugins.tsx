import { useEffect, useRef, useState, type ChangeEvent } from 'react';

import { api, callApi } from '../api/client';
import {
  downloadPlugin,
  togglePluginEnabled,
  uninstallPlugin,
  type PluginActionContext,
} from '../components/plugins/actions';
import { archiveUploadOptions } from '../components/plugins/archive-io';
import {
  reloadPlugins,
  usePluginsDataStore,
} from '../components/plugins/data-store';
import { PluginDevelopmentSection } from '../components/plugins/development-section';
import { pluginDisplayName } from '../components/plugins/format';
import { PluginInstallDialog, type StagedPluginUpload } from '../components/plugins/install-dialog';
import { PluginsList } from '../components/plugins/list';
import { useTranslation } from '../i18n/translation';
import { useWebPluginClientState } from '../plugins/client-state';
import { syncWebPlugins } from '../plugins/loader';
import type { Route } from './+types/dashboard-admin-plugins';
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
  SETTINGS_COLUMN_MAX_WIDTH_CLASS,
  SETTINGS_PAGE_CLASS,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { MessageBar, MessageBarBody, MessageBarTitle } from '@floway-dev/web-winui';

export async function clientLoader({ request }: Route.ClientLoaderArgs) {
  await requireDashboardAdmin(request);
  return null;
}

export default function DashboardAdminPlugins() {
  const { t, i18n } = useTranslation();
  const toasts = useOutcomeToasts();
  const webClientState = useWebPluginClientState();
  const plugins = usePluginsDataStore(state => state.plugins);
  const sdkMeta = usePluginsDataStore(state => state.sdkMeta);
  const sdkError = usePluginsDataStore(state => state.sdkError);
  const pageError = usePluginsDataStore(state => state.error);
  const setPageError = usePluginsDataStore(state => state.setError);
  const setSdkError = usePluginsDataStore(state => state.setSdkError);
  const upsertPluginLocal = usePluginsDataStore(state => state.upsertPluginLocal);

  const [busyIds, setBusyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [stagedUpload, setStagedUpload] = useState<StagedPluginUpload | null>(null);
  const [committing, setCommitting] = useState(false);
  const [commitError, setCommitError] = useState<string | null>(null);
  const installInputRef = useRef<HTMLInputElement>(null);
  const validationSeqRef = useRef(0);
  const validationAbortRef = useRef<AbortController | null>(null);

  const cancelPendingValidation = () => {
    validationSeqRef.current += 1;
    validationAbortRef.current?.abort();
    validationAbortRef.current = null;
  };

  useEffect(() => () => {
    cancelPendingValidation();
  }, []);

  const markBusy = (id: string, busy: boolean) => {
    setBusyIds(current => {
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const actionContext: PluginActionContext = {
    isBusy: id => busyIds.has(id),
    setBusy: markBusy,
    onError: setPageError,
    language: i18n.language,
    t,
    toasts,
  };

  const existingForStaged = stagedUpload?.phase === 'ready' && plugins !== null
    ? plugins.find(item => item.id === stagedUpload.report.id) ?? null
    : null;

  const openInstallPicker = () => {
    installInputRef.current?.click();
  };

  const closeInstallDialog = () => {
    cancelPendingValidation();
    setStagedUpload(null);
    setCommitError(null);
  };

  const handleInstallFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    cancelPendingValidation();
    const seq = validationSeqRef.current;
    const controller = new AbortController();
    validationAbortRef.current = controller;

    setPageError(null);
    setCommitError(null);
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch (error) {
      if (validationSeqRef.current !== seq) return;
      setStagedUpload({ phase: 'error', error: errorMessage(error) });
      return;
    }

    if (validationSeqRef.current !== seq) return;
    setStagedUpload({ phase: 'validating', fileName: file.name });

    const result = await callApi(() =>
      api.api.plugins.validate.$post(undefined, archiveUploadOptions(bytes, controller.signal)));
    if (validationSeqRef.current !== seq) return;

    if (result.error) {
      setStagedUpload({ phase: 'error', error: result.error.message });
      return;
    }

    setStagedUpload({ phase: 'ready', bytes, report: result.data });
  };

  const handleCommitInstall = async (upload: Extract<StagedPluginUpload, { phase: 'ready' }>) => {
    setCommitting(true);
    setCommitError(null);

    const isUpdate = existingForStaged !== null;
    const handle = toasts.start(t(
      isUpdate ? 'plugins.install.toast.updatePending' : 'plugins.install.toast.pending',
      { name: pluginDisplayName(upload.report, i18n.language) },
    ));
    const result = await callApi(() => api.api.plugins.$post(
      undefined,
      archiveUploadOptions(upload.bytes),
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
      { name: pluginDisplayName(result.data, i18n.language) },
    ));
  };

  const handleToggleEnabled = (plugin: PluginRuntimeReport, enabled: boolean) =>
    togglePluginEnabled(plugin, enabled, actionContext);

  const handleDownload = (plugin: PluginRuntimeReport) =>
    downloadPlugin(plugin, actionContext);

  const handleUninstall = async (plugin: PluginRuntimeReport): Promise<string | null> => {
    const outcome = await uninstallPlugin(plugin, actionContext);
    return outcome.status === 'error' ? outcome.error : null;
  };

  return (
    <section className={`dashboard-page ${SETTINGS_COLUMN_MAX_WIDTH_CLASS}`}>
      <PageHeader className={SETTINGS_COLUMN_MAX_WIDTH_CLASS} title={t('plugins.title')} />

      {webClientState.syncError !== null && (
        <MessageBar intent="error">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.syncError.title')}</MessageBarTitle>
            {t('plugins.syncError.detail', { message: webClientState.syncError })}
          </MessageBarBody>
        </MessageBar>
      )}

      {pageError && (
        <OutcomeMessageBar onDismiss={() => setPageError(null)}>{pageError}</OutcomeMessageBar>
      )}

      <div aria-label={t('plugins.list.ariaLabel')} className={SETTINGS_PAGE_CLASS} role="region">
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
          />
        )}

        <PluginDevelopmentSection onError={setSdkError} sdkError={sdkError} sdkMeta={sdkMeta} />
      </div>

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
        onClose={closeInstallDialog}
        onCommit={upload => void handleCommitInstall(upload)}
        onDismissCommitError={() => setCommitError(null)}
        staged={stagedUpload}
      />
    </section>
  );
}
