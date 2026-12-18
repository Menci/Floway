import {
  Add24Regular,
  ArrowDownloadRegular,
  DeleteRegular,
  MoreHorizontalRegular,
  PuzzlePiece24Regular,
} from '@fluentui/react-icons';
import { useMemo, useState, type ReactNode } from 'react';

import { useTranslation } from '../../i18n/translation';
import { useWebPluginClientState, type WebPluginClientStatus } from '../../plugins/client-state';
import {
  describePluginIssue,
  pluginProvidesText,
  sortPluginsByName,
} from './status';
import type { PluginRuntimeReport } from '@floway-dev/gateway-plugins-shared';
import { slideForwardNavigation } from '@floway-dev/web-lib';
import {
  ConfirmFlyoutPopover,
  SETTINGS_PAGE_CLASS,
  SettingsCard,
  Switch,
  useDangerActionClasses,
  useRouteAddress,
} from '@floway-dev/web-ui';
import { InlineMarkdown } from '@floway-dev/web-ui/markdown';
import { fluentComponents } from '@floway-dev/web-winui';

const {
  Button,
  Menu,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Text,
  Tooltip,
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
  criticalText: {
    color: 'var(--winui-system-fill-critical)',
  },
  cautionText: {
    color: 'var(--winui-system-fill-caution)',
  },
  metaLink: {
    color: 'inherit',
    display: 'inline-flex',
    maxWidth: '100%',
    minWidth: 0,
    position: 'relative',
    textDecorationLine: 'none',
    zIndex: 1,
  },
  metaPipe: {
    color: 'var(--winui-text-fill-tertiary)',
    flexShrink: 0,
    marginInline: '8px',
    userSelect: 'none',
  },
  metaPart: {
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  },
  metaFixed: {
    flexShrink: 0,
    whiteSpace: 'nowrap',
  },
  trailing: {
    alignItems: 'center',
    columnGap: '16px',
    display: 'flex',
    flexShrink: 0,
  },
  tooltipGrid: {
    display: 'grid',
    gap: '6px',
    maxWidth: '340px',
    paddingBlock: '2px',
  },
  tooltipSection: {
    display: 'grid',
    gap: '2px',
  },
  tooltipList: {
    display: 'grid',
    gap: '1px',
  },
  // DevHome ExperimentalFeaturesPage bare flush-left empty list message.
  // https://github.com/microsoft/devhome/blob/d52734ce0e33a82af3313d24c3c2979c37b68bab/settings/DevHome.Settings/Views/ExperimentalFeaturesPage.xaml#L62-L64
  emptyInline: {
    padding: '12px 2px',
  },
});

export function PluginsList({
  busyIds,
  installBusy,
  onDownload,
  onInstallClick,
  onToggleEnabled,
  onUninstall,
  plugins,
  supported,
}: {
  busyIds: ReadonlySet<string>;
  installBusy: boolean;
  onDownload: (plugin: PluginRuntimeReport) => Promise<void>;
  onInstallClick: () => void;
  onToggleEnabled: (plugin: PluginRuntimeReport, enabled: boolean) => Promise<void>;
  onUninstall: (plugin: PluginRuntimeReport) => Promise<string | null>;
  plugins: readonly PluginRuntimeReport[];
  supported: boolean;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const clientState = useWebPluginClientState();
  const sortedPlugins = useMemo(() => sortPluginsByName(plugins), [plugins]);

  return (
    <div aria-label={t('plugins.list.ariaLabel')} className={SETTINGS_PAGE_CLASS} role="region">
      <SettingsCard
        description={<InlineMarkdown>{t('plugins.install.description')}</InlineMarkdown>}
        header={t('plugins.install.title')}
        icon={<Add24Regular />}
        iconClassName={supported ? undefined : styles.disabledIcon}
        onClick={supported && !installBusy ? onInstallClick : undefined}
      />

      {sortedPlugins.length === 0 ? (
        <div className={styles.emptyInline}>
          <Text block className="text-fui-fg2">{t('plugins.empty')}</Text>
        </div>
      ) : (
        sortedPlugins.map(plugin => (
          <PluginCardRow
            busy={busyIds.has(plugin.id)}
            clientStatus={clientState.plugins[plugin.id]?.status}
            key={plugin.id}
            onDownload={onDownload}
            onToggleEnabled={onToggleEnabled}
            onUninstall={onUninstall}
            plugin={plugin}
            supported={supported}
          />
        ))
      )}
    </div>
  );
}

function PluginCardRow({
  busy,
  clientStatus,
  onDownload,
  onToggleEnabled,
  onUninstall,
  plugin,
  supported,
}: {
  busy: boolean;
  clientStatus: WebPluginClientStatus | undefined;
  onDownload: (plugin: PluginRuntimeReport) => Promise<void>;
  onToggleEnabled: (plugin: PluginRuntimeReport, enabled: boolean) => Promise<void>;
  onUninstall: (plugin: PluginRuntimeReport) => Promise<string | null>;
  plugin: PluginRuntimeReport;
  supported: boolean;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const dangerClasses = useDangerActionClasses();
  const [moreButton, setMoreButton] = useState<HTMLElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const detailPath = `/dashboard/admin/plugins/${encodeURIComponent(plugin.id)}`;
  const metaAddress = useRouteAddress(detailPath, undefined, slideForwardNavigation);
  const issue = describePluginIssue(plugin, clientStatus, t);
  const inUse = plugin.inUse.length > 0;
  const author = plugin.manifest?.author?.trim() ?? '';
  const description = plugin.manifest?.description?.trim() ?? '';

  const iconClassName = !plugin.enabled
    ? styles.disabledIcon
    : issue?.tone === 'critical'
      ? styles.criticalIcon
      : issue?.tone === 'caution'
        ? styles.cautionIcon
        : undefined;

  const parts: Array<{ key: string; node: ReactNode; fixed?: boolean }> = [];
  if (issue !== null) {
    parts.push({
      key: 'issue',
      fixed: true,
      node: (
        <span className={issue.tone === 'critical' ? styles.criticalText : styles.cautionText}>
          {issue.shortLabel}
        </span>
      ),
    });
  }
  parts.push({ key: 'version', fixed: true, node: plugin.version });
  if (author.length > 0) {
    parts.push({ key: 'author', fixed: true, node: author });
  }
  if (description.length > 0) {
    parts.push({ key: 'description', node: description });
  }

  const openDeleteFlyout = () => {
    // Open after Fluent's Menu completes its close transition and focus return
    // so the closing menu does not immediately dismiss the confirmation flyout.
    window.requestAnimationFrame(() => setDeleteOpen(true));
  };

  return (
    <div data-plugin-id={plugin.id}>
      <SettingsCard
        action={
          <div className={styles.trailing}>
            <Switch
              aria-label={t('plugins.actions.toggleNamed', { name: plugin.name })}
              checked={plugin.enabled}
              disabled={!supported || busy}
              onChange={(_, data) => void onToggleEnabled(plugin, data.checked)}
            />
            <Menu>
              <MenuTrigger disableButtonEnhancement>
                <Button
                  appearance="subtle"
                  aria-label={t('plugins.actions.actionsNamed', { name: plugin.name })}
                  disabled={busy}
                  icon={<MoreHorizontalRegular />}
                  ref={setMoreButton}
                />
              </MenuTrigger>
              <MenuPopover>
                <MenuList>
                  <MenuItem
                    icon={<ArrowDownloadRegular />}
                    onClick={() => void onDownload(plugin)}
                  >
                    {t('plugins.actions.download')}
                  </MenuItem>
                  <MenuItem
                    className={inUse ? undefined : dangerClasses.menuItem}
                    disabled={inUse || busy}
                    icon={<DeleteRegular />}
                    onClick={openDeleteFlyout}
                  >
                    {t(inUse ? 'plugins.actions.uninstallInUse' : 'plugins.actions.uninstall')}
                  </MenuItem>
                </MenuList>
              </MenuPopover>
            </Menu>
            <ConfirmFlyoutPopover
              actionLabel={t('plugins.actions.uninstall')}
              disabled={busy}
              message={t('plugins.uninstallDialog.message', { name: plugin.name })}
              onConfirm={() => onUninstall(plugin)}
              onOpenChange={setDeleteOpen}
              open={deleteOpen}
              positioning={{ target: moreButton, position: 'below', align: 'end' }}
              title={t('plugins.uninstallDialog.title')}
            />
          </div>
        }
        actionIcon={null}
        ariaLabel={plugin.name}
        description={
          <Tooltip
            content={{ children: <PluginMetaTooltip clientStatus={clientStatus} plugin={plugin} /> }}
            relationship="description"
          >
            <a
              {...metaAddress}
              className={styles.metaLink}
              data-settings-card-trigger=""
              tabIndex={-1}
            >
              {parts.map((part, index) => (
                <span className={part.fixed ? styles.metaFixed : styles.metaPart} key={part.key}>
                  {index > 0 && <span aria-hidden className={styles.metaPipe}>|</span>}
                  {part.node}
                </span>
              ))}
            </a>
          </Tooltip>
        }
        header={<Text block truncate wrap={false}>{plugin.name}</Text>}
        icon={<PuzzlePiece24Regular />}
        iconClassName={iconClassName}
        navigationOptions={slideForwardNavigation}
        to={detailPath}
      />
    </div>
  );
}

function PluginMetaTooltip({
  clientStatus,
  plugin,
}: {
  clientStatus: WebPluginClientStatus | undefined;
  plugin: PluginRuntimeReport;
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const issue = describePluginIssue(plugin, clientStatus, t);
  const provides = pluginProvidesText(plugin);
  const author = plugin.manifest?.author?.trim() ?? '';
  const description = plugin.manifest?.description?.trim() ?? '';

  return (
    <div className={styles.tooltipGrid}>
      {issue !== null && (
        <div className={styles.tooltipSection}>
          <Text size={200} weight="semibold">{issue.title}</Text>
          <Text className="text-fui-fg2" size={200}><InlineMarkdown>{issue.detail}</InlineMarkdown></Text>
        </div>
      )}
      <div className={styles.tooltipSection}>
        <Text size={200} weight="semibold">{t('plugins.list.tooltipId')}</Text>
        <Text font="monospace" size={200}>{plugin.id}</Text>
      </div>
      {author.length > 0 && (
        <div className={styles.tooltipSection}>
          <Text size={200} weight="semibold">{t('plugins.list.tooltipAuthor')}</Text>
          <Text size={200}>{author}</Text>
        </div>
      )}
      {description.length > 0 && (
        <div className={styles.tooltipSection}>
          <Text size={200} weight="semibold">{t('plugins.list.tooltipDescription')}</Text>
          <Text size={200}>{description}</Text>
        </div>
      )}
      {provides.length > 0 && (
        <div className={styles.tooltipSection}>
          <Text size={200} weight="semibold">{t('plugins.list.tooltipProvides')}</Text>
          <Text size={200}>{provides}</Text>
        </div>
      )}
      {plugin.inUse.length > 0 && (
        <div className={styles.tooltipSection}>
          <Text size={200} weight="semibold">{t('plugins.list.tooltipUsedBy')}</Text>
          <div className={styles.tooltipList}>
            {plugin.inUse.map(ref => (
              <Text key={ref.upstreamId} size={200}>{ref.upstreamName}</Text>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
