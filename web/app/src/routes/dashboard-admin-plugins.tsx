import {
  ArrowUploadRegular,
  DeleteRegular,
  PuzzlePiece24Regular,
} from '@fluentui/react-icons';
import { useCallback, useId, useRef, useState, type ChangeEvent } from 'react';

import { abortOptions, api, callApi, type ApiResult } from '../api/client';
import { useTranslation } from '../i18n/translation';
import {
  mergePluginDiagnostics,
  useWebPluginClientState,
  type WebPluginClientStatus,
} from '../plugins/client-state';
import { PluginDiagnosticsList } from '../plugins/diagnostics-list';
import { syncWebPlugins } from '../plugins/loader';
import type { Route } from './+types/dashboard-admin-plugins';
import { requireDashboardAdmin } from './guards';
import { revalidateOnPathnameChange } from './revalidation';
import {
  PLUGIN_ARCHIVE_EXTENSION,
  type PluginDiagnosticItem,
  type PluginOverallStatus,
  type PluginRuntimeReport,
  type PluginServerStatus,
  type PluginWebStatus,
} from '@floway-dev/gateway-plugins-shared';
import { errorMessage } from '@floway-dev/web-lib';
import {
  ConfirmDialog,
  EmptyStateLine,
  OutcomeMessageBar,
  PageHeader,
  Panel,
  PANEL_STACK_CLASS,
  ResourceListActions,
  SectionHeader,
  SETTINGS_PAGE_CLASS,
  SETTINGS_SECTION_HEADER_CLASS,
  StatusBadge,
  Switch,
  useDangerActionClasses,
  useDialogInvocation,
  useOutcomeToasts,
  useRefresh,
  type BadgeTone,
} from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const {
  Button,
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Spinner,
  Text,
  Tooltip,
} = fluentComponents;

type DisplayedWebStatus = PluginWebStatus | 'failed';

type PluginMutation =
  | { readonly kind: 'install' }
  | { readonly kind: 'toggle' }
  | { readonly kind: 'upgrade'; readonly id: string }
  | { readonly kind: 'uninstall' };

interface LoaderData {
  readonly supported: boolean | null;
  readonly plugins: readonly PluginRuntimeReport[] | null;
  readonly error: string | null;
}

type StagedUpload =
  | { readonly phase: 'validating'; readonly fileName: string; readonly fileSize: number }
  | { readonly phase: 'error'; readonly fileName: string; readonly fileSize: number; readonly error: string }
  | {
    readonly phase: 'ready';
    readonly fileName: string;
    readonly fileSize: number;
    readonly bytes: ArrayBuffer;
    readonly report: PluginRuntimeReport;
  };

const archiveUploadOptions = (bytes: ArrayBuffer) => ({
  headers: { 'Content-Type': 'application/octet-stream' },
  init: { body: bytes },
});

const loadPageData = async (signal?: AbortSignal): Promise<LoaderData> => {
  const result = await callApi(() => api.api.plugins.$get(undefined, abortOptions(signal)));
  if (result.error) {
    return {
      supported: null,
      plugins: null,
      error: result.error.message,
    };
  }
  return {
    supported: result.data.supported,
    plugins: result.data.plugins,
    error: null,
  };
};

export async function clientLoader(): Promise<LoaderData> {
  await requireDashboardAdmin();
  return await loadPageData();
}

export const shouldRevalidate = revalidateOnPathnameChange;

const overallStatusTone = (status: PluginOverallStatus): BadgeTone => {
  switch (status) {
  case 'active':
    return 'success';
  case 'partial':
    return 'warning';
  case 'incompatible':
    return 'danger';
  case 'disabled':
    return 'neutral';
  }
};

const serverStatusTone = (status: PluginServerStatus): BadgeTone => {
  switch (status) {
  case 'active':
    return 'success';
  case 'incompatible':
  case 'failed':
    return 'danger';
  case 'disabled':
  case 'not-provided':
    return 'neutral';
  }
};

const webStatusTone = (status: DisplayedWebStatus): BadgeTone => {
  switch (status) {
  case 'compatible':
    return 'success';
  case 'warning':
    return 'warning';
  case 'incompatible':
  case 'failed':
    return 'danger';
  case 'disabled':
  case 'not-provided':
    return 'neutral';
  }
};

const effectiveWebStatusFor = (
  plugin: PluginRuntimeReport,
  clientStatus: WebPluginClientStatus | undefined,
): DisplayedWebStatus => {
  if (clientStatus === 'failed' && (plugin.webStatus === 'compatible' || plugin.webStatus === 'warning')) {
    return 'failed';
  }
  return plugin.webStatus;
};

const effectiveOverallStatusFor = (
  plugin: PluginRuntimeReport,
  displayedWebStatus: DisplayedWebStatus,
): PluginOverallStatus => {
  if (!plugin.enabled) return 'disabled';
  if (displayedWebStatus !== 'failed') return plugin.status;
  if (plugin.serverStatus === 'active') return 'partial';
  return 'incompatible';
};

export default function DashboardAdminPlugins({ loaderData }: Route.ComponentProps) {
  const { t } = useTranslation();
  const toasts = useOutcomeToasts();
  const clientState = useWebPluginClientState();
  const [data, setData] = useState<LoaderData>(loaderData);
  const [actionError, setActionError] = useState<string | null>(null);
  const [stagedUpload, setStagedUpload] = useState<StagedUpload | null>(null);
  const [mutation, setMutation] = useState<PluginMutation | null>(null);
  const [uninstallError, setUninstallError] = useState<string | null>(null);
  const uninstallDialog = useDialogInvocation<PluginRuntimeReport>();
  const installInputRef = useRef<HTMLInputElement>(null);

  const reload = useCallback(async (signal: AbortSignal) => {
    const next = await loadPageData(signal);
    if (signal.aborted) return;
    setData(current => ({
      supported: next.supported ?? current.supported,
      plugins: next.plugins ?? current.plugins,
      error: next.error,
    }));
  }, []);
  const { refresh, refreshing } = useRefresh(reload);

  const supported = data.supported === true;
  const installing = mutation?.kind === 'install';
  const uninstalling = mutation?.kind === 'uninstall';
  const mutating = mutation !== null;
  const busy = refreshing || mutating || stagedUpload?.phase === 'validating';

  const syncAndRefresh = async () => {
    await syncWebPlugins();
    await refresh();
  };

  const runPluginMutation = async <T,>(options: {
    nextMutation: PluginMutation;
    pendingToast: string;
    execute: () => Promise<ApiResult<T>>;
    onError: (message: string) => void;
    onBeforeSync?: () => void;
    successToast: (data: T) => string;
  }) => {
    setMutation(options.nextMutation);
    const handle = toasts.start(options.pendingToast);
    const result = await options.execute();
    if (result.error) {
      handle.settle();
      setMutation(null);
      options.onError(result.error.message);
      return;
    }
    options.onBeforeSync?.();
    await syncAndRefresh();
    setMutation(null);
    handle.succeed(options.successToast(result.data));
  };

  const handleRefresh = async () => {
    setActionError(null);
    await syncAndRefresh();
  };

  const handleInstallFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;

    setActionError(null);
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch (error) {
      setActionError(errorMessage(error));
      return;
    }

    setStagedUpload({ phase: 'validating', fileName: file.name, fileSize: file.size });

    const result = await callApi(() => api.api.plugins.validate.$post(undefined, archiveUploadOptions(bytes)));
    if (result.error) {
      setStagedUpload({ phase: 'error', fileName: file.name, fileSize: file.size, error: result.error.message });
      return;
    }

    setStagedUpload({ phase: 'ready', fileName: file.name, fileSize: file.size, bytes, report: result.data });
  };

  const handleInstallCommit = async () => {
    if (stagedUpload?.phase !== 'ready') return;
    setActionError(null);
    await runPluginMutation({
      nextMutation: { kind: 'install' },
      pendingToast: t('plugins.install.toast.pending', { name: stagedUpload.report.name }),
      execute: () => callApi(() => api.api.plugins.$post(undefined, archiveUploadOptions(stagedUpload.bytes))),
      onError: setActionError,
      onBeforeSync: () => setStagedUpload(null),
      successToast: installed => t('plugins.install.toast.success', { name: installed.name }),
    });
  };

  const handleToggle = async (plugin: PluginRuntimeReport, enabled: boolean) => {
    setActionError(null);
    await runPluginMutation({
      nextMutation: { kind: 'toggle' },
      pendingToast: t('plugins.toast.toggle.pending', { name: plugin.name }),
      execute: () => callApi(() => api.api.plugins[':id'].$patch({ param: { id: plugin.id }, json: { enabled } })),
      onError: setActionError,
      successToast: () => t(enabled ? 'plugins.toast.toggle.enabled' : 'plugins.toast.toggle.disabled', { name: plugin.name }),
    });
  };

  const handleUpgrade = async (plugin: PluginRuntimeReport, file: File) => {
    setActionError(null);
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch (error) {
      setActionError(errorMessage(error));
      return;
    }
    await runPluginMutation({
      nextMutation: { kind: 'upgrade', id: plugin.id },
      pendingToast: t('plugins.toast.upgrade.pending', { name: plugin.name }),
      execute: () => callApi(() => api.api.plugins[':id'].$put({ param: { id: plugin.id } }, archiveUploadOptions(bytes))),
      onError: setActionError,
      successToast: upgraded => t('plugins.toast.upgrade.success', { name: upgraded.name }),
    });
  };

  const openUninstallDialog = (plugin: PluginRuntimeReport) => {
    setUninstallError(null);
    uninstallDialog.open(plugin);
  };

  const handleUninstallConfirm = async (plugin: PluginRuntimeReport) => {
    setUninstallError(null);
    await runPluginMutation({
      nextMutation: { kind: 'uninstall' },
      pendingToast: t('plugins.toast.uninstall.pending', { name: plugin.name }),
      execute: () => callApi(() => api.api.plugins[':id'].$delete({ param: { id: plugin.id } })),
      onError: setUninstallError,
      onBeforeSync: () => uninstallDialog.close(),
      successToast: () => t('plugins.toast.uninstall.success', { name: plugin.name }),
    });
  };

  return (
    <section aria-busy={busy} className="dashboard-page max-w-[960px]">
      <PageHeader
        actions={
          <ResourceListActions
            disabled={mutating}
            onRefresh={() => void handleRefresh()}
            refreshLabel={t('plugins.actions.refresh')}
            refreshing={refreshing}
          />
        }
        title={t('plugins.title')}
      />

      {data.error && (
        <OutcomeMessageBar onDismiss={() => setData(current => ({ ...current, error: null }))}>
          {data.error}
        </OutcomeMessageBar>
      )}

      {actionError && (
        <OutcomeMessageBar onDismiss={() => setActionError(null)}>
          {actionError}
        </OutcomeMessageBar>
      )}

      {data.supported === false && (
        <MessageBar intent="info" layout="multiline">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.unsupported.title')}</MessageBarTitle>
            {t('plugins.unsupported.description')}
          </MessageBarBody>
        </MessageBar>
      )}

      <div className={SETTINGS_PAGE_CLASS}>
        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader level={4} title={t('plugins.install.heading')} />
        </div>

        <Panel className="grid gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <Text size={300} className="text-fui-fg2">
              {t('plugins.install.description')}
            </Text>
            <Button
              appearance="primary"
              disabled={!supported || busy}
              icon={<ArrowUploadRegular />}
              onClick={() => installInputRef.current?.click()}
            >
              {t('plugins.actions.upload')}
            </Button>
          </div>

          {stagedUpload && (
            <div className="grid gap-3 border-0 border-t border-solid border-fui-divider pt-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Text weight="semibold">
                  {t('plugins.install.selectedFile', {
                    name: stagedUpload.fileName,
                    size: stagedUpload.fileSize,
                  })}
                </Text>
                <Button
                  appearance="subtle"
                  disabled={installing}
                  onClick={() => setStagedUpload(null)}
                >
                  {t('plugins.actions.cancel')}
                </Button>
              </div>

              {stagedUpload.phase === 'validating' && (
                <div className="inline-flex items-center gap-2">
                  <Spinner size="tiny" />
                  <Text size={200} className="text-fui-fg2">
                    {t('plugins.install.validating', { name: stagedUpload.fileName })}
                  </Text>
                </div>
              )}

              {stagedUpload.phase === 'error' && (
                <OutcomeMessageBar onDismiss={() => setStagedUpload(null)}>
                  {stagedUpload.error}
                </OutcomeMessageBar>
              )}

              {stagedUpload.phase === 'ready' && (
                <div className="grid gap-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <Text size={200} weight="semibold" className="text-fui-fg2">
                      {t('plugins.install.validatedTitle')}
                    </Text>
                    <Text weight="semibold">{stagedUpload.report.name}</Text>
                    <Text font="monospace" size={200} className="text-fui-fg2">{stagedUpload.report.id}</Text>
                    <Text font="monospace" size={200} className="text-fui-fg2">{`v${stagedUpload.report.version}`}</Text>
                  </div>
                  <PluginStatusBadges
                    displayedWebStatus={stagedUpload.report.webStatus}
                    overallStatus={stagedUpload.report.status}
                    plugin={stagedUpload.report}
                  />
                  <PluginDiagnosticsList diagnostics={stagedUpload.report.diagnostics} />
                  <div className="flex justify-end gap-2">
                    <Button
                      disabled={installing}
                      onClick={() => setStagedUpload(null)}
                    >
                      {t('plugins.actions.cancel')}
                    </Button>
                    <Button
                      appearance="primary"
                      disabled={!supported || (busy && !installing)}
                      disabledFocusable={installing}
                      icon={installing ? <Spinner size="tiny" /> : <ArrowUploadRegular />}
                      onClick={() => void handleInstallCommit()}
                    >
                      {t('plugins.actions.install')}
                    </Button>
                  </div>
                </div>
              )}
            </div>
          )}
        </Panel>

        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader
            level={4}
            title={data.plugins === null
              ? t('plugins.installed.heading')
              : `${t('plugins.installed.heading')} (${data.plugins.length})`}
          />
        </div>

        {data.plugins === null ? (
          <Panel>
            <EmptyStateLine>{t('common.errors.viewUnavailable')}</EmptyStateLine>
          </Panel>
        ) : data.plugins.length === 0 ? (
          <Panel>
            <EmptyStateLine>{t('plugins.empty')}</EmptyStateLine>
          </Panel>
        ) : (
          <div className={PANEL_STACK_CLASS}>
            {data.plugins.map(plugin => {
              const clientEntry = clientState.plugins[plugin.id];
              const displayedWebStatus = effectiveWebStatusFor(plugin, clientEntry?.status);
              const overallStatus = effectiveOverallStatusFor(plugin, displayedWebStatus);
              const diagnostics = mergePluginDiagnostics(plugin.diagnostics, clientEntry?.diagnostics ?? []);
              return (
                <PluginCard
                  busy={busy}
                  diagnostics={diagnostics}
                  displayedWebStatus={displayedWebStatus}
                  key={plugin.id}
                  onToggle={enabled => void handleToggle(plugin, enabled)}
                  onUninstall={() => openUninstallDialog(plugin)}
                  onUpgrade={file => void handleUpgrade(plugin, file)}
                  overallStatus={overallStatus}
                  plugin={plugin}
                  supported={supported}
                  upgrading={mutation?.kind === 'upgrade' && mutation.id === plugin.id}
                />
              );
            })}
          </div>
        )}
      </div>

      <input
        accept={PLUGIN_ARCHIVE_EXTENSION}
        className="hidden"
        data-plugin-install-input=""
        onChange={event => void handleInstallFileSelect(event)}
        ref={installInputRef}
        type="file"
      />

      {uninstallDialog.invocation && (
        <ConfirmDialog
          actionLabel={t('plugins.actions.uninstall')}
          busy={uninstalling}
          error={uninstallError}
          key={uninstallDialog.invocation.key}
          message={t('plugins.uninstallDialog.message', {
            id: uninstallDialog.invocation.value.id,
            name: uninstallDialog.invocation.value.name,
          })}
          onConfirm={() => void handleUninstallConfirm(uninstallDialog.invocation!.value)}
          onDismissError={() => setUninstallError(null)}
          onOpenChange={open => { if (!open) uninstallDialog.close(); }}
          open={uninstallDialog.isOpen}
          title={t('plugins.uninstallDialog.title')}
        />
      )}
    </section>
  );
}

function PluginStatusBadges({
  displayedWebStatus,
  overallStatus,
  plugin,
}: {
  displayedWebStatus: DisplayedWebStatus;
  overallStatus: PluginOverallStatus;
  plugin: PluginRuntimeReport;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-wrap items-center gap-2">
      <StatusBadge tone={overallStatusTone(overallStatus)}>
        {t(`plugins.status.overall.${overallStatus}`)}
      </StatusBadge>
      <StatusBadge tone={serverStatusTone(plugin.serverStatus)}>
        {t(`plugins.status.server.${plugin.serverStatus}`)}
      </StatusBadge>
      <StatusBadge tone={webStatusTone(displayedWebStatus)}>
        {t(`plugins.status.web.${displayedWebStatus}`)}
      </StatusBadge>
      {plugin.overridesBuiltins.length > 0 && (
        <StatusBadge tone="accent">
          {t('plugins.badges.overridesBuiltins', { kinds: plugin.overridesBuiltins.join(', ') })}
        </StatusBadge>
      )}
      {plugin.inUse.length > 0 && (
        <StatusBadge tone="warning">
          {t('plugins.badges.inUse', { upstreams: plugin.inUse.map(ref => ref.upstreamName).join(', ') })}
        </StatusBadge>
      )}
    </div>
  );
}

function PluginCard({
  busy,
  diagnostics,
  displayedWebStatus,
  onToggle,
  onUninstall,
  onUpgrade,
  overallStatus,
  plugin,
  supported,
  upgrading,
}: {
  busy: boolean;
  diagnostics: readonly PluginDiagnosticItem[];
  displayedWebStatus: DisplayedWebStatus;
  onToggle: (enabled: boolean) => void;
  onUninstall: () => void;
  onUpgrade: (file: File) => void;
  overallStatus: PluginOverallStatus;
  plugin: PluginRuntimeReport;
  supported: boolean;
  upgrading: boolean;
}) {
  const { t } = useTranslation();
  const dangerClasses = useDangerActionClasses();
  const upgradeInputRef = useRef<HTMLInputElement>(null);
  const inUseHintId = useId();
  const inUse = plugin.inUse.length > 0;
  const inUseNames = plugin.inUse.map(ref => ref.upstreamName).join(', ');
  const uninstallBlockedMessage = t('plugins.inUse.uninstallBlocked', { upstreams: inUseNames });

  const handleUpgradeFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) onUpgrade(file);
  };

  const uninstallButton = (
    <Button
      aria-describedby={inUse ? inUseHintId : undefined}
      aria-label={t('plugins.actions.uninstallNamed', { name: plugin.name })}
      className={dangerClasses.button}
      disabled={!supported || busy || inUse}
      icon={<DeleteRegular />}
      onClick={onUninstall}
    >
      {t('plugins.actions.uninstall')}
    </Button>
  );

  return (
    <Panel className="grid gap-3" data-plugin-id={plugin.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex items-start gap-3 min-w-0">
          <span aria-hidden className="flex-none pt-0.5 text-fui-fg2">
            <PuzzlePiece24Regular />
          </span>
          <div className="grid gap-0.5 min-w-0">
            <div className="flex flex-wrap items-baseline gap-2">
              <Text weight="semibold">{plugin.name}</Text>
              <Text font="monospace" size={200} className="text-fui-fg2">{plugin.id}</Text>
              <Text font="monospace" size={200} className="text-fui-fg2">{`v${plugin.version}`}</Text>
            </div>
            {plugin.manifest?.description && (
              <Text size={200} className="text-fui-fg2">{plugin.manifest.description}</Text>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Switch
            aria-label={t('plugins.actions.toggleNamed', { name: plugin.name })}
            checked={plugin.enabled}
            disabled={!supported || busy}
            onChange={(_, detail) => onToggle(detail.checked)}
          />
          <Button
            aria-label={t('plugins.actions.upgradeNamed', { name: plugin.name })}
            disabled={!supported || (busy && !upgrading)}
            disabledFocusable={upgrading}
            icon={upgrading ? <Spinner size="tiny" /> : <ArrowUploadRegular />}
            onClick={() => upgradeInputRef.current?.click()}
          >
            {t('plugins.actions.upgrade')}
          </Button>
          {inUse ? (
            <Tooltip content={uninstallBlockedMessage} relationship="description">
              <span className="inline-flex">{uninstallButton}</span>
            </Tooltip>
          ) : uninstallButton}
        </div>
      </div>

      <PluginStatusBadges
        displayedWebStatus={displayedWebStatus}
        overallStatus={overallStatus}
        plugin={plugin}
      />

      {inUse && (
        <Text id={inUseHintId} size={200} className="text-fui-fg2">
          {uninstallBlockedMessage}
        </Text>
      )}

      {diagnostics.length > 0 && (
        <div className="grid gap-2 border-0 border-t border-solid border-fui-divider pt-3">
          <Text size={200} weight="semibold" className="text-fui-fg2">
            {t('plugins.diagnostics.title')}
          </Text>
          <PluginDiagnosticsList diagnostics={diagnostics} />
        </div>
      )}

      <input
        accept={PLUGIN_ARCHIVE_EXTENSION}
        className="hidden"
        data-plugin-upgrade-input={plugin.id}
        onChange={handleUpgradeFileChange}
        ref={upgradeInputRef}
        type="file"
      />
    </Panel>
  );
}
