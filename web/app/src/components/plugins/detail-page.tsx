import {
  ArrowDownload24Regular,
  Delete24Regular,
  Info24Regular,
  PuzzlePiece24Regular,
  PuzzlePieceRegular,
} from '@fluentui/react-icons';
import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router';

import { type TFunction, useTranslation } from '../../i18n/translation';
import { useWebPluginClientState } from '../../plugins/client-state';
import {
  downloadPlugin,
  togglePluginEnabled,
  uninstallPlugin,
  type PluginActionContext,
} from './actions';
import { usePluginsDataStore } from './data-store';
import {
  dedupePluginUsageRefs,
  describePluginIssue,
  pluginDescription,
  pluginDisplayName,
  pluginIssueTone,
  pluginProvidesText,
  sortPluginsByDisplayName,
  type PluginUsageDisplayItem,
} from './format';
import { PluginIssuesExpander } from './issues-expander';
import { PluginPanelSection } from './panel-section';
import { usePluginSharedStyles } from './styles';
import {
  mergePluginDiagnostics,
  resolvePluginLocalizedText,
  type PluginRuntimeReport,
} from '@floway-dev/gateway-plugins-shared';
import { pageNavigation, slideBackNavigation } from '@floway-dev/web-lib';
import {
  ConfirmFlyoutPopover,
  OutcomeMessageBar,
  PageHeader,
  RouteLink,
  SETTINGS_COLUMN_MAX_WIDTH_CLASS,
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
import { MessageBar, MessageBarBody, MessageBarTitle, Text } from '@floway-dev/web-winui';

const pluginUsedBySummary = (
  uniqueUsage: readonly PluginUsageDisplayItem[],
  t: TFunction,
): string | null => {
  if (uniqueUsage.length === 0) return null;
  const names = uniqueUsage.map(item => item.ref.resourceName);
  return names.length <= 2
    ? names.join(', ')
    : t('plugins.list.usedBySummary', {
        first: names.slice(0, 2).join(', '),
        count: names.length - 2,
      });
};

export function PluginDetailPage({
  plugin,
  plugins,
}: {
  plugin: PluginRuntimeReport;
  plugins: readonly PluginRuntimeReport[];
}) {
  const { t, i18n } = useTranslation();
  const sharedStyles = usePluginSharedStyles();
  const navigate = useNavigate();
  const toasts = useOutcomeToasts();
  const clientState = useWebPluginClientState();
  const pickerQuery = usePluginsDataStore(state => state.pickerQuery);
  const pickerScrollTop = usePluginsDataStore(state => state.pickerScrollTop);
  const pickerHasScroll = usePluginsDataStore(state => state.pickerHasScroll);
  const setPickerQuery = usePluginsDataStore(state => state.setPickerQuery);
  const setPickerScrollTop = usePluginsDataStore(state => state.setPickerScrollTop);

  const [busy, setBusy] = useState(false);
  const [enabling, setEnabling] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteAnchor, setDeleteAnchor] = useState<HTMLElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const clientEntry = clientState.plugins[plugin.id];
  const issue = describePluginIssue(plugin, clientEntry?.status, t);
  const diagnostics = mergePluginDiagnostics(plugin.diagnostics, clientEntry?.diagnostics ?? []);
  const displayName = pluginDisplayName(plugin, i18n.language);
  const provides = pluginProvidesText(plugin, i18n.language, t);
  const uniqueUsage = dedupePluginUsageRefs(plugin.inUse);
  const usedBy = pluginUsedBySummary(uniqueUsage, t);
  const inUse = uniqueUsage.length > 0;
  const author = plugin.manifest?.author?.trim() ?? '';
  const description = pluginDescription(plugin, i18n.language);

  const switcherItems = useMemo(() =>
    sortPluginsByDisplayName(plugins, i18n.language).map(item => {
      const tone = pluginIssueTone(item, clientState.plugins[item.id]?.status);
      const iconCls = !item.enabled
        ? sharedStyles.disabledIcon
        : tone === 'critical'
          ? sharedStyles.criticalTone
          : tone === 'caution'
            ? sharedStyles.cautionTone
            : undefined;
      return {
        id: item.id,
        label: pluginDisplayName(item, i18n.language),
        icon: iconCls
          ? <PuzzlePieceRegular className={iconCls} />
          : <PuzzlePieceRegular />,
      };
    }), [clientState.plugins, i18n.language, plugins, sharedStyles.cautionTone, sharedStyles.criticalTone, sharedStyles.disabledIcon]);

  const actionContext: PluginActionContext = {
    isBusy: () => busy,
    setBusy: (_id, nextBusy) => setBusy(nextBusy),
    onError: setError,
    language: i18n.language,
    t,
    toasts,
    preloadPanel: true,
  };

  const handleSwitchPlugin = (item: { id: string }) => {
    if (item.id === plugin.id) return;
    void navigate(`/dashboard/admin/plugins/${encodeURIComponent(item.id)}`, pageNavigation);
  };

  const handleToggleEnabled = async (enabled: boolean) => {
    if (busy) return;
    if (enabled) setEnabling(true);
    try {
      await togglePluginEnabled(plugin, enabled, actionContext);
    } finally {
      if (enabled) setEnabling(false);
    }
  };

  const handleDownload = () => downloadPlugin(plugin, actionContext);

  const handleUninstall = async (): Promise<string | null> => {
    const outcome = await uninstallPlugin(plugin, actionContext);
    if (outcome.status === 'ok') {
      void navigate('/dashboard/admin/plugins', slideBackNavigation);
      return null;
    }
    return outcome.status === 'error' ? outcome.error : null;
  };

  return (
    <div className="grid gap-4 min-w-0">
      <PageHeader
        breadcrumbAriaLabel={t('plugins.breadcrumbLabel')}
        className={SETTINGS_COLUMN_MAX_WIDTH_CLASS}
        segments={[
          { label: t('plugins.title'), to: '/dashboard/admin/plugins' },
          {
            label: displayName,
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
                triggerAriaLabel={t('plugins.switcher.triggerAriaLabel', { name: displayName })}
                triggerLabel={displayName}
              />
            ),
          },
        ]}
      />

      {clientState.syncError !== null && (
        <MessageBar intent="error">
          <MessageBarBody>
            <MessageBarTitle>{t('plugins.syncError.title')}</MessageBarTitle>
            {t('plugins.syncError.detail', { message: clientState.syncError })}
          </MessageBarBody>
        </MessageBar>
      )}

      {error && (
        <OutcomeMessageBar onDismiss={() => setError(null)}>{error}</OutcomeMessageBar>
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
              disabled={busy}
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
              uniqueUsage.length === 0 ? (
                <Text className="text-fui-fg3" size={300}>{t('plugins.detail.usedByNone')}</Text>
              ) : (
                <div className="flex flex-wrap justify-end gap-x-3 gap-y-1">
                  {uniqueUsage.map(({ key, isUpstream, ref }) => (
                    isUpstream
                      ? (
                          <RouteLink
                            key={key}
                            to={`/dashboard/providers/upstreams/${encodeURIComponent(ref.resourceId)}`}
                          >
                            {ref.resourceName}
                          </RouteLink>
                        )
                      : (
                          <Text className="text-fui-fg2" key={key} size={300}>
                            {ref.resourceName}
                          </Text>
                        )
                  ))}
                </div>
              )
            }
            header={t('plugins.detail.usedBy')}
          />
        </SettingsExpander>

        <PluginIssuesExpander diagnostics={diagnostics} />

        {plugin.enabled && !enabling && plugin.manifest?.contributions.panel !== undefined && (
          <PluginPanelSection
            panelTitle={
              plugin.manifest.contributions.panel.title !== undefined
                ? resolvePluginLocalizedText(plugin.manifest.contributions.panel.title, i18n.language)
                : t('plugins.detail.sectionPanel')
            }
            pluginId={plugin.id}
            pluginSha256={plugin.sha256}
          />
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
            iconClassName={inUse ? sharedStyles.disabledIcon : undefined}
            onClick={inUse || busy ? undefined : () => setDeleteOpen(true)}
          />
          <ConfirmFlyoutPopover
            actionLabel={t('plugins.actions.uninstall')}
            disabled={busy}
            message={t('plugins.uninstallDialog.message', { name: displayName })}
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
