import {
  ArrowUploadRegular,
  DeleteRegular,
  PuzzlePiece24Regular,
} from '@fluentui/react-icons';
import { useCallback, useId, useRef, useState, type ChangeEvent } from 'react';

import {
  installPluginArchive,
  listPlugins,
  setPluginEnabled,
  uninstallPlugin,
  upgradePluginArchive,
  validatePluginArchive,
} from '../api/plugins';
import { useTranslation } from '../i18n/translation';
import { PluginDiagnosticsList } from '../plugins/diagnostics-list';
import { syncWebPlugins, useWebPluginClientState } from '../plugins/loader';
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

interface LoaderData {
  readonly supported: boolean | null;
  readonly plugins: readonly PluginRuntimeReport[] | null;
  readonly error: string | null;
}

interface StagedUpload {
  readonly fileName: string;
  readonly fileSize: number;
  readonly bytes: ArrayBuffer;
  readonly validating: boolean;
  readonly report: PluginRuntimeReport | null;
  readonly error: string | null;
}

const loadPageData = async (signal?: AbortSignal): Promise<LoaderData> => {
  const result = await listPlugins(signal);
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

const readFileBytes = async (file: File): Promise<ArrayBuffer> => {
  if (typeof file.arrayBuffer === 'function') {
    return await file.arrayBuffer();
  }
  return await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read plugin archive'));
    reader.readAsArrayBuffer(file);
  });
};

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

const mergeDiagnostics = (
  serverDiagnostics: readonly PluginDiagnosticItem[],
  clientDiagnostics: readonly PluginDiagnosticItem[],
): readonly PluginDiagnosticItem[] => {
  if (clientDiagnostics.length === 0) return serverDiagnostics;
  const merged = [...serverDiagnostics];
  for (const item of clientDiagnostics) {
    const duplicate = merged.some(existing =>
      existing.side === item.side
      && existing.severity === item.severity
      && existing.code === item.code
      && existing.message === item.message
      && existing.packageName === item.packageName
      && existing.symbolName === item.symbolName
      && existing.detail === item.detail);
    if (!duplicate) merged.push(item);
  }
  return merged;
};

const effectiveWebStatusFor = (
  plugin: PluginRuntimeReport,
  clientStatus: 'loaded' | 'incompatible' | 'failed' | undefined,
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
  const [installing, setInstalling] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [upgradingId, setUpgradingId] = useState<string | null>(null);
  const [uninstalling, setUninstalling] = useState(false);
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
  const mutating = installing || togglingId !== null || upgradingId !== null || uninstalling;
  const busy = refreshing || mutating || (stagedUpload?.validating ?? false);

  const handleRefresh = async () => {
    setActionError(null);
    await syncWebPlugins();
    await refresh();
  };

  const handleInstallFileSelect = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || !supported) return;

    setActionError(null);
    let bytes: ArrayBuffer;
    try {
      bytes = await readFileBytes(file);
    } catch (error) {
      setActionError(error instanceof Error ? error.message : String(error));
      return;
    }

    setStagedUpload({
      fileName: file.name,
      fileSize: file.size,
      bytes,
      validating: true,
      report: null,
      error: null,
    });

    const result = await validatePluginArchive(bytes);
    if (result.error) {
      setStagedUpload({
        fileName: file.name,
        fileSize: file.size,
        bytes,
        validating: false,
        report: null,
        error: result.error.message,
      });
      return;
    }

    setStagedUpload({
      fileName: file.name,
      fileSize: file.size,
      bytes,
      validating: false,
      report: result.data,
      error: null,
    });
  };

  const handleInstallCommit = async () => {
    if (!stagedUpload || stagedUpload.report === null || installing) return;
    setInstalling(true);
    setActionError(null);
    const pluginName = stagedUpload.report.name;
    const handle = toasts.start(t('plugins.install.toast.pending', { name: pluginName }));
    const result = await installPluginArchive(stagedUpload.bytes);
    if (result.error) {
      handle.settle();
      setInstalling(false);
      setActionError(result.error.message);
      return;
    }
    setStagedUpload(null);
    await syncWebPlugins();
    await refresh();
    setInstalling(false);
    handle.succeed(t('plugins.install.toast.success', { name: result.data.name }));
  };

  const handleToggle = async (plugin: PluginRuntimeReport, enabled: boolean) => {
    if (!supported || mutating) return;
    setTogglingId(plugin.id);
    setActionError(null);
    const handle = toasts.start(t('plugins.toast.toggle.pending', { name: plugin.name }));
    const result = await setPluginEnabled(plugin.id, enabled);
    if (result.error) {
      handle.settle();
      setTogglingId(null);
      setActionError(result.error.message);
      return;
    }
    await syncWebPlugins();
    await refresh();
    setTogglingId(null);
    handle.succeed(t(enabled ? 'plugins.toast.toggle.enabled' : 'plugins.toast.toggle.disabled', { name: plugin.name }));
  };

  const handleUpgrade = async (plugin: PluginRuntimeReport, file: File) => {
    if (!supported || mutating) return;
    setUpgradingId(plugin.id);
    setActionError(null);
    let bytes: ArrayBuffer;
    try {
      bytes = await readFileBytes(file);
    } catch (error) {
      setUpgradingId(null);
      setActionError(error instanceof Error ? error.message : String(error));
      return;
    }
    const handle = toasts.start(t('plugins.toast.upgrade.pending', { name: plugin.name }));
    const result = await upgradePluginArchive(plugin.id, bytes);
    if (result.error) {
      handle.settle();
      setUpgradingId(null);
      setActionError(result.error.message);
      return;
    }
    await syncWebPlugins();
    await refresh();
    setUpgradingId(null);
    handle.succeed(t('plugins.toast.upgrade.success', { name: result.data.name }));
  };

  const openUninstallDialog = (plugin: PluginRuntimeReport) => {
    setUninstallError(null);
    uninstallDialog.open(plugin);
  };

  const handleUninstallConfirm = async (plugin: PluginRuntimeReport) => {
    setUninstalling(true);
    setUninstallError(null);
    const handle = toasts.start(t('plugins.toast.uninstall.pending', { name: plugin.name }));
    const result = await uninstallPlugin(plugin.id);
    if (result.error) {
      handle.settle();
      setUninstalling(false);
      setUninstallError(result.error.message);
      return;
    }
    uninstallDialog.close();
    await syncWebPlugins();
    await refresh();
    setUninstalling(false);
    handle.succeed(t('plugins.toast.uninstall.success', { name: plugin.name }));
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

              {stagedUpload.validating && (
                <div className="inline-flex items-center gap-2">
                  <Spinner size="tiny" />
                  <Text size={200} className="text-fui-fg2">
                    {t('plugins.install.validating', { name: stagedUpload.fileName })}
                  </Text>
                </div>
              )}

              {stagedUpload.error && (
                <OutcomeMessageBar onDismiss={() => setStagedUpload(null)}>
                  {stagedUpload.error}
                </OutcomeMessageBar>
              )}

              {stagedUpload.report && (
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
                  {stagedUpload.report.diagnostics.length > 0 && (
                    <PluginDiagnosticsList diagnostics={stagedUpload.report.diagnostics} />
                  )}
                  <div className="flex justify-end gap-2">
                    <Button
                      disabled={installing}
                      onClick={() => setStagedUpload(null)}
                    >
                      {t('plugins.actions.cancel')}
                    </Button>
                    <Button
                      appearance="primary"
                      disabled={!supported}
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
              const diagnostics = mergeDiagnostics(plugin.diagnostics, clientEntry?.diagnostics ?? []);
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
                  toggling={togglingId === plugin.id}
                  upgrading={upgradingId === plugin.id}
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
  toggling,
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
  toggling: boolean;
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
            disabled={!supported || (busy && !toggling)}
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
