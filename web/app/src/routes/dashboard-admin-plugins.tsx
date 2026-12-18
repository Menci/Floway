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
import { PluginInstallDialog, type StagedPluginUpload } from '../components/plugins/install-dialog';
import { PluginsList } from '../components/plugins/list';
import { useTranslation } from '../i18n/translation';
import { syncWebPlugins } from '../plugins/loader';
import { requireDashboardAdmin } from './guards';
import {
  PLUGIN_ARCHIVE_EXTENSION,
  type PluginRuntimeReport,
} from '@floway-dev/gateway-plugins-shared';
import { errorMessage, isAbortError } from '@floway-dev/web-lib';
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
      if (validationSeqRef.current !== seq || controller.signal.aborted || isAbortError(error)) return;
      setStagedUpload({ phase: 'error', fileName: file.name, error: errorMessage(error) });
      return;
    }

    if (validationSeqRef.current !== seq || controller.signal.aborted) return;
    setStagedUpload({ phase: 'validating', fileName: file.name });

    const result = await callApi(() =>
      api.api.plugins.validate.$post(undefined, archiveUploadOptions(bytes, controller.signal)));
    if (validationSeqRef.current !== seq || controller.signal.aborted) return;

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
    // Unified idempotent install-or-update endpoint (`POST /api/plugins`).
    const result = await callApi(() => api.api.plugins.$post(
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

  const handleToggleEnabled = (plugin: PluginRuntimeReport, enabled: boolean) =>
    togglePluginEnabled(plugin, enabled, actionContext);

  const handleDownload = (plugin: PluginRuntimeReport) =>
    downloadPlugin(plugin, actionContext);

  const handleUninstall = async (plugin: PluginRuntimeReport): Promise<string | null> => {
    const outcome = await uninstallPlugin(plugin, actionContext);
    return outcome.status === 'error' ? outcome.error : null;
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
        onClose={closeInstallDialog}
        onCommit={() => void handleCommitInstall()}
        onDismissCommitError={() => setCommitError(null)}
        staged={stagedUpload}
        supported={supported === true}
      />
    </section>
  );
}
