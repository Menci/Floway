import {
  ArrowDownload24Regular,
  Delete24Regular,
  Info24Regular,
  PuzzlePiece24Regular,
  PuzzlePieceRegular,
} from '@fluentui/react-icons';
import { useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router';

import { useTranslation } from '../../i18n/translation';
import { mergePluginDiagnostics, useWebPluginClientState } from '../../plugins/client-state';
import {
  downloadPlugin,
  togglePluginEnabled,
  uninstallPlugin,
  type PluginActionContext,
} from './actions';
import { usePluginsDataStore } from './data-store';
import { PluginIssuesExpander } from './issues-expander';
import {
  describePluginIssue,
  pluginIssueTone,
  pluginProvidesText,
  pluginUsedBySummary,
} from './status';
import { usePluginSharedStyles } from './styles';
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
  const sharedStyles = usePluginSharedStyles();
  const navigate = useNavigate();
  const toasts = useOutcomeToasts();
  const clientState = useWebPluginClientState();
  const storedPlugins = usePluginsDataStore(state => state.plugins);
  const pickerQuery = usePluginsDataStore(state => state.pickerQuery);
  const pickerScrollTop = usePluginsDataStore(state => state.pickerScrollTop);
  const pickerHasScroll = usePluginsDataStore(state => state.pickerHasScroll);
  const setPickerQuery = usePluginsDataStore(state => state.setPickerQuery);
  const setPickerScrollTop = usePluginsDataStore(state => state.setPickerScrollTop);
  const setStoreError = usePluginsDataStore(state => state.setError);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleteAnchor, setDeleteAnchor] = useState<HTMLElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const clientEntry = clientState.plugins[plugin.id];
  const issue = describePluginIssue(plugin, clientEntry?.status, t);
  const diagnostics = mergePluginDiagnostics(plugin.diagnostics, clientEntry?.diagnostics ?? []);
  const provides = pluginProvidesText(plugin);
  const usedBy = pluginUsedBySummary(plugin, t);
  const inUse = plugin.inUse.length > 0;
  const author = plugin.manifest?.author?.trim() ?? '';
  const description = plugin.manifest?.description?.trim() ?? '';

  const switcherItems = useMemo(() => {
    const source = storedPlugins ?? [plugin];
    return source.map(item => {
      const tone = item.enabled ? pluginIssueTone(item, clientState.plugins[item.id]?.status) : null;
      const iconCls = !item.enabled
        ? sharedStyles.disabledIcon
        : tone === 'critical'
          ? sharedStyles.criticalIcon
          : tone === 'caution'
            ? sharedStyles.cautionIcon
            : undefined;
      return {
        id: item.id,
        label: item.name,
        icon: iconCls
          ? <PuzzlePieceRegular className={iconCls} />
          : <PuzzlePieceRegular />,
      };
    });
  }, [clientState.plugins, plugin, sharedStyles.cautionIcon, sharedStyles.criticalIcon, sharedStyles.disabledIcon, storedPlugins]);

  const actionContext: PluginActionContext = {
    isBusy: () => busy,
    setBusy: (_id, nextBusy) => setBusy(nextBusy),
    onError: setError,
    onStoreError: setStoreError,
    t,
    toasts,
  };

  const handleSwitchPlugin = (item: { id: string }) => {
    if (item.id === plugin.id) return;
    void navigate(`/dashboard/admin/plugins/${encodeURIComponent(item.id)}`, pageNavigation);
  };

  const handleToggleEnabled = (enabled: boolean) =>
    togglePluginEnabled(plugin, enabled, actionContext);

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
                    ref.contributionType === 'upstreams' || ref.contributionType === 'upstream'
                      ? (
                          <Link
                            className={styles.inlineLink}
                            key={`${ref.contributionType}:${ref.resourceId}`}
                            to={`/dashboard/providers/upstreams/${encodeURIComponent(ref.resourceId)}`}
                          >
                            {ref.resourceName}
                          </Link>
                        )
                      : (
                          <Text className="text-fui-fg2" key={`${ref.contributionType}:${ref.resourceId}`} size={300}>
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
