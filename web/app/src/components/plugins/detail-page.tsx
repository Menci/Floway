import {
  ArrowDownload24Regular,
  Delete24Regular,
  DismissCircle24Regular,
  ErrorCircle24Regular,
  Info24Regular,
  PuzzlePiece24Regular,
  PuzzlePieceRegular,
} from '@fluentui/react-icons';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { api, callApi } from '../../api/client';
import { useTranslation } from '../../i18n/translation';
import { mergePluginDiagnostics, useWebPluginClientState } from '../../plugins/client-state';
import { formatDiagnosticsSummary, PluginDiagnosticsList } from '../../plugins/diagnostics-list';
import { syncWebPlugins } from '../../plugins/loader';
import {
  downloadPluginArchive,
  reloadPlugins,
  usePluginsDataStore,
} from './data-store';
import {
  describePluginIssue,
  pluginProvidesText,
  pluginUsedBySummary,
  sortPluginsByName,
} from './status';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import { pageNavigation, slideBackNavigation } from '@floway-dev/web-lib';
import {
  ConfirmFlyoutPopover,
  OutcomeMessageBar,
  PageHeader,
  SETTINGS_PAGE_CLASS,
  SETTINGS_SECTION_HEADER_CLASS,
  SearchableMenuFlyout,
  SectionHeader,
  SettingsCard,
  SettingsExpander,
  SettingsExpanderItem,
  SettingsSwitch,
  useOutcomeToasts,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { fluentComponents } from '@floway-dev/web-winui';

const {
  MessageBar,
  MessageBarBody,
  MessageBarTitle,
  Text,
  makeStyles,
} = fluentComponents;

const useStyles = makeStyles({
  disabledIcon: {
    color: 'var(--winui-text-fill-secondary)',
  },
  criticalIcon: {
    color: 'var(--winui-system-fill-critical)',
  },
  cautionIcon: {
    color: 'var(--winui-system-fill-caution)',
  },
  inlineLink: {
    color: 'var(--winui-accent-text-fill-primary)',
    textDecorationLine: 'none',
    ':hover': {
      textDecorationLine: 'underline',
    },
  },
});

export function PluginDetailPage({
  plugin,
  supported,
}: {
  plugin: PluginRuntimeReport;
  supported: boolean;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const navigate = useNavigate();
  const toasts = useOutcomeToasts();
  const clientState = useWebPluginClientState();
  const storedPlugins = usePluginsDataStore(state => state.plugins);
  const pickerQuery = usePluginsDataStore(state => state.pickerQuery);
  const pickerScrollTop = usePluginsDataStore(state => state.pickerScrollTop);
  const pickerHasScroll = usePluginsDataStore(state => state.pickerHasScroll);
  const setPickerQuery = usePluginsDataStore(state => state.setPickerQuery);
  const setPickerScrollTop = usePluginsDataStore(state => state.setPickerScrollTop);
  const patchPluginLocal = usePluginsDataStore(state => state.patchPluginLocal);
  const upsertPluginLocal = usePluginsDataStore(state => state.upsertPluginLocal);
  const removePluginLocal = usePluginsDataStore(state => state.removePluginLocal);
  const setStoreError = usePluginsDataStore(state => state.setError);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteAnchor, setDeleteAnchor] = useState<HTMLElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const clientEntry = clientState.plugins[plugin.id];
  const issue = describePluginIssue(plugin, clientEntry?.status, t);
  const diagnostics = mergePluginDiagnostics(plugin.diagnostics, clientEntry?.diagnostics ?? []);
  const hasDiagnosticError = diagnostics.some(item => item.severity === 'error');
  const provides = pluginProvidesText(plugin);
  const usedBy = pluginUsedBySummary(plugin, t);
  const inUse = plugin.inUse.length > 0;
  const author = plugin.manifest?.author?.trim() ?? '';
  const description = plugin.manifest?.description?.trim() ?? '';

  const switcherItems = useMemo(() => {
    const source = sortPluginsByName(storedPlugins ?? [plugin]);
    return source.map(item => {
      const iconCls = !item.enabled
        ? styles.disabledIcon
        : (() => {
            const itemIssue = describePluginIssue(item, clientState.plugins[item.id]?.status, t);
            if (itemIssue?.tone === 'critical') return styles.criticalIcon;
            if (itemIssue?.tone === 'caution') return styles.cautionIcon;
            return undefined;
          })();
      return {
        id: item.id,
        label: item.name,
        icon: iconCls
          ? <PuzzlePieceRegular className={iconCls} />
          : <PuzzlePieceRegular />,
      };
    });
  }, [clientState.plugins, plugin, storedPlugins, styles.cautionIcon, styles.criticalIcon, styles.disabledIcon, t]);

  const handleSwitchPlugin = (item: { id: string }) => {
    if (item.id === plugin.id) return;
    void navigate(`/dashboard/admin/plugins/${encodeURIComponent(item.id)}`, pageNavigation);
  };

  const handleToggleEnabled = async (enabled: boolean) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    patchPluginLocal(plugin.id, { enabled });
    const handle = toasts.start(t('plugins.toast.toggle.pending', { name: plugin.name }));
    const result = await callApi(() => api.api.plugins[':id'].$patch({
      param: { id: plugin.id },
      json: { enabled },
    }));
    if (result.error) {
      handle.settle();
      patchPluginLocal(plugin.id, { enabled: plugin.enabled });
      setError(result.error.message);
      setBusy(false);
      return;
    }
    await syncWebPlugins();
    const refreshed = await reloadPlugins();
    if (refreshed.error !== null) {
      upsertPluginLocal(result.data);
      setError(refreshed.error);
    }
    setBusy(false);
    handle.succeed(t(enabled ? 'plugins.toast.toggle.enabled' : 'plugins.toast.toggle.disabled', { name: plugin.name }));
  };

  const handleDownload = async () => {
    if (busy) return;
    setError(null);
    const downloadError = await downloadPluginArchive(plugin);
    if (downloadError !== null) {
      setError(downloadError);
    }
  };

  const handleUninstall = async (): Promise<string | null> => {
    setBusy(true);
    const handle = toasts.start(t('plugins.toast.uninstall.pending', { name: plugin.name }));
    const result = await callApi(() => api.api.plugins[':id'].$delete({ param: { id: plugin.id } }));
    if (result.error) {
      handle.settle();
      setBusy(false);
      return result.error.message;
    }
    await syncWebPlugins();
    const refreshed = await reloadPlugins();
    if (refreshed.error !== null) {
      removePluginLocal(plugin.id);
      setStoreError(refreshed.error);
    }
    setBusy(false);
    handle.succeed(t('plugins.toast.uninstall.success', { name: plugin.name }));
    void navigate('/dashboard/admin/plugins', slideBackNavigation);
    return null;
  };

  return (
    <div className="grid gap-3 min-w-0">
      <PageHeader
        breadcrumbAriaLabel={t('plugins.breadcrumbLabel')}
        segments={[
          { label: t('plugins.title'), to: '/dashboard/admin/plugins' },
          {
            label: plugin.name,
            renderCurrent: () => (
              <SearchableMenuFlyout
                clearAriaLabel={t('plugins.switcher.clearFilter')}
                emptyLabel={t('plugins.switcher.empty')}
                hasSavedScroll={pickerHasScroll}
                items={switcherItems}
                listAriaLabel={t('plugins.list.ariaLabel')}
                onQueryChange={setPickerQuery}
                onScrollTopChange={setPickerScrollTop}
                onSelect={handleSwitchPlugin}
                placeholder={t('plugins.switcher.placeholder')}
                query={pickerQuery}
                scrollTop={pickerScrollTop}
                searchAriaLabel={t('plugins.switcher.placeholder')}
                selectedId={plugin.id}
                triggerAriaLabel={t('plugins.switcher.triggerAriaLabel', { name: plugin.name })}
                triggerLabel={plugin.name}
              />
            ),
          },
        ]}
      />

      {error && (
        <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>
      )}

      {!supported && (
        <MessageBar intent="info">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.unsupported.title')}</MessageBarTitle>
            <InlineMarkdown>{t('plugins.unsupported.description')}</InlineMarkdown>
          </MessageBarBody>
        </MessageBar>
      )}

      {issue !== null && (
        <MessageBar intent={issue.tone === 'critical' ? 'error' : 'warning'}>
          <MessageBarBody>
            <MessageBarTitle>{issue.title}</MessageBarTitle>
            <InlineMarkdown>{issue.detail}</InlineMarkdown>
          </MessageBarBody>
        </MessageBar>
      )}

      <div className={SETTINGS_PAGE_CLASS}>
        <SettingsCard
          action={
            <SettingsSwitch
              checked={plugin.enabled}
              disabled={!supported || busy}
              label={t('plugins.detail.enabled')}
              onChange={checked => void handleToggleEnabled(checked)}
            />
          }
          description={t('plugins.detail.enabledDescription')}
          header={t('plugins.detail.enabled')}
          icon={<PuzzlePiece24Regular />}
        />

        <SettingsExpander
          contentFlush
          defaultOpen
          header={t('plugins.detail.about')}
          icon={<Info24Regular />}
        >
          <SettingsExpanderItem
            action={<Text className="text-fui-fg2" font="monospace" size={300}>{plugin.id}</Text>}
            header={t('plugins.detail.pluginId')}
          />
          <SettingsExpanderItem
            action={<Text className="text-fui-fg2" size={300}>{plugin.version}</Text>}
            header={t('plugins.detail.version')}
          />
          {author.length > 0 && (
            <SettingsExpanderItem
              action={<Text className="text-fui-fg2" size={300}>{author}</Text>}
              header={t('plugins.detail.author')}
            />
          )}
          {description.length > 0 && (
            <SettingsExpanderItem
              action={<Text className="text-fui-fg2" size={300}>{description}</Text>}
              header={t('plugins.detail.description')}
            />
          )}
          {provides.length > 0 && (
            <SettingsExpanderItem
              action={<Text className="text-fui-fg2" size={300}>{provides}</Text>}
              header={t('plugins.detail.provides')}
            />
          )}
          <SettingsExpanderItem
            action={
              plugin.inUse.length === 0 ? (
                <Text className="text-fui-fg3" size={300}>{t('plugins.detail.usedByNone')}</Text>
              ) : (
                <div className="flex flex-wrap justify-end gap-x-3 gap-y-1">
                  {plugin.inUse.map(ref => (
                    <Link
                      className={styles.inlineLink}
                      key={ref.upstreamId}
                      to={`/dashboard/providers/upstreams/${encodeURIComponent(ref.upstreamId)}`}
                    >
                      {ref.upstreamName}
                    </Link>
                  ))}
                </div>
              )
            }
            header={t('plugins.detail.usedBy')}
          />
        </SettingsExpander>

        {diagnostics.length > 0 && (
          <SettingsExpander
            contentFlush
            defaultOpen
            description={formatDiagnosticsSummary(diagnostics, t)}
            header={t('plugins.detail.issues')}
            icon={hasDiagnosticError ? <DismissCircle24Regular /> : <ErrorCircle24Regular />}
          >
            <PluginDiagnosticsList diagnostics={diagnostics} />
          </SettingsExpander>
        )}

        <div className={SETTINGS_SECTION_HEADER_CLASS}>
          <SectionHeader level={4} title={t('plugins.detail.sectionActions')} />
        </div>

        <SettingsCard
          description={<InlineMarkdown>{t('plugins.detail.downloadDescription')}</InlineMarkdown>}
          header={t('plugins.actions.download')}
          icon={<ArrowDownload24Regular />}
          onClick={busy ? undefined : () => void handleDownload()}
        />

        <div ref={setDeleteAnchor}>
          <SettingsCard
            description={inUse && usedBy ? t('plugins.detail.uninstallUsedBy', { upstreams: usedBy }) : undefined}
            header={t(inUse ? 'plugins.actions.uninstallInUse' : 'plugins.actions.uninstall')}
            icon={<Delete24Regular />}
            iconClassName={inUse ? styles.disabledIcon : undefined}
            onClick={inUse || busy ? undefined : () => setDeleteOpen(true)}
          />
          <ConfirmFlyoutPopover
            actionLabel={t('plugins.actions.uninstall')}
            disabled={busy}
            message={t('plugins.uninstallDialog.message', { name: plugin.name })}
            onConfirm={handleUninstall}
            onOpenChange={setDeleteOpen}
            open={deleteOpen}
            positioning={{ target: deleteAnchor, position: 'below', align: 'end' }}
            title={t('plugins.uninstallDialog.title')}
          />
        </div>
      </div>
    </div>
  );
}
