import { Add24Regular, DeleteRegular, MoreHorizontalRegular } from '@fluentui/react-icons';
import { useMemo, useState } from 'react';

import { KeyIcon } from './key-icons';
import type { ApiKey, UpstreamOption } from '../../api/types';
import { fluentComponents } from '../../fluent';
import { type TFunction, useTranslation } from '../../i18n/translation';
import { dateTime, relativeTime, shortDate } from '../../lib/format-time';
import { slideForwardNavigation } from '../../lib/page-navigation';
import { useLocale } from '../../lib/use-locale';
import { useNow } from '../../lib/use-now';
import { ConfirmFlyoutPopover } from '../ui/confirm-flyout';
import { useDangerActionClasses } from '../ui/danger';
import { Switch } from '../ui/fluent-form-controls';
import { SETTINGS_PAGE_CLASS } from '../ui/layout';
import { useRouteAddress } from '../ui/route-link';
import { SettingsCard } from '../ui/settings-card';
import { copyOutcomeIcon, useCopyLabel, type ClipboardCopy } from '../ui/use-copy-to-clipboard';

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
  mergeClasses,
} = fluentComponents;

const RELATIVE_REFRESH_MS = 30_000;

const useStyles = makeStyles({
  disabledIcon: {
    color: 'var(--winui-text-fill-secondary)',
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
  metaTime: {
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

export function ApiKeysList({
  busyIds,
  clipboard,
  keys,
  onDelete,
  onToggleEnabled,
  upstreams,
}: {
  busyIds: ReadonlySet<string>;
  clipboard: ClipboardCopy;
  keys: ApiKey[];
  onDelete: (key: ApiKey) => Promise<string | null>;
  onToggleEnabled: (key: ApiKey, enabled: boolean) => Promise<void>;
  upstreams: UpstreamOption[];
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const locale = useLocale();
  const now = useNow(RELATIVE_REFRESH_MS);
  const upstreamById = useMemo(
    () => new Map(upstreams.map(upstream => [upstream.id, upstream])),
    [upstreams],
  );

  return <div aria-label={t('apiKeys.list.ariaLabel')} className={SETTINGS_PAGE_CLASS} role="region">
    <SettingsCard
      header={t('apiKeys.newItem.title')}
      icon={<Add24Regular />}
      navigationOptions={slideForwardNavigation}
      to="/dashboard/services/api-keys/new"
    />

    {keys.length === 0
      ? <div className={styles.emptyInline}>
          <Text block className="text-fui-fg2">{t('apiKeys.empty')}</Text>
        </div>
      : keys.map(apiKey => (
          <ApiKeyCardRow
            apiKey={apiKey}
            busy={busyIds.has(apiKey.id)}
            clipboard={clipboard}
            key={apiKey.id}
            locale={locale}
            now={now}
            onDelete={onDelete}
            onToggleEnabled={onToggleEnabled}
            upstreamById={upstreamById}
            upstreams={upstreams}
          />
        ))}
  </div>;
}

function ApiKeyCardRow({
  apiKey,
  busy,
  clipboard,
  locale,
  now,
  onDelete,
  onToggleEnabled,
  upstreamById,
  upstreams,
}: {
  apiKey: ApiKey;
  busy: boolean;
  clipboard: ClipboardCopy;
  locale: string;
  now: number;
  onDelete: (key: ApiKey) => Promise<string | null>;
  onToggleEnabled: (key: ApiKey, enabled: boolean) => Promise<void>;
  upstreamById: Map<string, UpstreamOption>;
  upstreams: UpstreamOption[];
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const copyLabel = useCopyLabel();
  const dangerClasses = useDangerActionClasses();
  const [moreButton, setMoreButton] = useState<HTMLElement | null>(null);
  const [deleteOpen, setDeleteOpen] = useState(false);

  const detailPath = `/dashboard/services/api-keys/${encodeURIComponent(apiKey.id)}`;
  const metaAddress = useRouteAddress(detailPath, undefined, slideForwardNavigation);
  const copyTag = `key-${apiKey.id}`;
  const upstreamsSummary = formatUpstreamsSummary(apiKey, upstreamById, t);
  const lastUsedSummary = formatLastUsedSummary(apiKey, locale, now, t);
  const tooltipContent = <ApiKeyMetaTooltip
    apiKey={apiKey}
    locale={locale}
    upstreamById={upstreamById}
    upstreams={upstreams}
  />;

  const openDeleteFlyout = () => {
    // Open after Fluent's Menu completes its close transition and focus return
    // so the closing menu does not immediately dismiss the confirmation flyout.
    window.requestAnimationFrame(() => setDeleteOpen(true));
  };

  return <SettingsCard
    action={<div className={styles.trailing}>
      <Switch
        aria-label={t('apiKeys.list.toggleNamed', { name: apiKey.name })}
        checked={apiKey.enabled}
        disabled={busy}
        onChange={(_, data) => void onToggleEnabled(apiKey, data.checked)}
      />
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <Button
            appearance="subtle"
            aria-label={t('apiKeys.list.actionsNamed', { name: apiKey.name })}
            disabled={busy}
            icon={<MoreHorizontalRegular />}
            ref={setMoreButton}
          />
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            <MenuItem
              icon={copyOutcomeIcon(clipboard.outcomeFor(copyTag))}
              onClick={() => clipboard.copy(apiKey.key, copyTag)}
            >
              {copyLabel(clipboard.outcomeFor(copyTag), t('apiKeys.actions.copy'))}
            </MenuItem>
            <MenuItem
              className={dangerClasses.menuItem}
              icon={<DeleteRegular />}
              onClick={openDeleteFlyout}
            >
              {t('apiKeys.actions.delete')}
            </MenuItem>
          </MenuList>
        </MenuPopover>
      </Menu>
      <ConfirmFlyoutPopover
        actionLabel={t('apiKeys.actions.delete')}
        disabled={busy}
        message={t('apiKeys.delete.message', { name: apiKey.name })}
        onConfirm={() => onDelete(apiKey)}
        onOpenChange={setDeleteOpen}
        open={deleteOpen}
        positioning={{ target: moreButton, position: 'below', align: 'end' }}
        title={t('apiKeys.delete.title')}
      />
    </div>}
    actionIcon={null}
    ariaLabel={apiKey.name}
    description={<Tooltip
      content={{ children: tooltipContent }}
      relationship="description"
    >
      <a
        {...metaAddress}
        className={styles.metaLink}
        data-settings-card-trigger=""
        tabIndex={-1}
      >
        <span className={styles.metaPart}>{upstreamsSummary}</span>
        <span aria-hidden className={styles.metaPipe}>|</span>
        <span className={styles.metaTime}>{lastUsedSummary}</span>
      </a>
    </Tooltip>}
    header={<Text block truncate wrap={false}>{apiKey.name}</Text>}
    icon={<KeyIcon enabled={apiKey.enabled} />}
    iconClassName={mergeClasses(!apiKey.enabled && styles.disabledIcon)}
    navigationOptions={slideForwardNavigation}
    to={detailPath}
  />;
}

function ApiKeyMetaTooltip({
  apiKey,
  locale,
  upstreamById,
  upstreams,
}: {
  apiKey: ApiKey;
  locale: string;
  upstreamById: Map<string, UpstreamOption>;
  upstreams: UpstreamOption[];
}) {
  const { t } = useTranslation();
  const styles = useStyles();
  const resolvedUpstreams = apiKey.upstream_ids === null
    ? upstreams.map(upstream => ({ id: upstream.id, name: upstream.name }))
    : apiKey.upstream_ids.map(id => ({ id, name: upstreamById.get(id)?.name ?? id }));

  return <div className={styles.tooltipGrid}>
    <div className={styles.tooltipSection}>
      <Text size={200} weight="semibold">{t('apiKeys.list.tooltipUpstreams')}</Text>
      {apiKey.upstream_ids === null
        ? <div className={styles.tooltipList}>
            <Text size={200}>{t('apiKeys.upstreams.allAvailable')}</Text>
            {resolvedUpstreams.map(item => <Text className="text-fui-fg2" key={item.id} size={200}>{item.name}</Text>)}
          </div>
        : resolvedUpstreams.length === 0
          ? <Text size={200}>{t('apiKeys.upstreams.none')}</Text>
          : <div className={styles.tooltipList}>
              {resolvedUpstreams.map(item => <Text key={item.id} size={200}>{item.name}</Text>)}
            </div>}
    </div>
    <div className={styles.tooltipSection}>
      <Text size={200} weight="semibold">{t('apiKeys.list.tooltipLastUsed')}</Text>
      <Text size={200}>{apiKey.last_used_at ? dateTime(apiKey.last_used_at, locale) : t('apiKeys.list.neverUsed')}</Text>
    </div>
    <div className={styles.tooltipSection}>
      <Text size={200} weight="semibold">{t('apiKeys.list.tooltipCreated')}</Text>
      <Text size={200}>{dateTime(apiKey.created_at, locale)}</Text>
    </div>
  </div>;
}

const formatUpstreamsSummary = (
  key: ApiKey,
  upstreamById: Map<string, UpstreamOption>,
  t: TFunction,
): string => {
  if (key.upstream_ids === null) return t('apiKeys.upstreams.all');
  if (key.upstream_ids.length === 0) return t('apiKeys.upstreams.none');
  const names = key.upstream_ids.map(id => upstreamById.get(id)?.name ?? id);
  return names.length <= 2
    ? names.join(', ')
    : t('apiKeys.upstreams.summary', {
        first: names.slice(0, 2).join(', '),
        count: names.length - 2,
      });
};

const formatLastUsedSummary = (
  key: ApiKey,
  locale: string,
  now: number,
  t: TFunction,
): string => {
  if (!key.last_used_at) return t('apiKeys.list.neverUsed');
  return relativeTime(key.last_used_at, locale, { now })
    ?? t('apiKeys.list.usedOn', { date: shortDate(key.last_used_at, locale) });
};
