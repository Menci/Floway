import { Info16Regular } from '@fluentui/react-icons';

import { Trans, useTranslation } from '../../i18n/translation';
import {
  CLIENT_SETTINGS_OVERRIDE_SCOPES,
  type ClientSettingsOverrideScope,
} from '@floway-dev/gateway-contracts';
import { SectionHeader, SETTINGS_SECTION_HEADER_CLASS } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Button, Text, Tooltip, makeStyles, mergeClasses } = fluentComponents;

const TOOLTIP_POSITIONING = { position: 'after', align: 'top' } as const;

const useStyles = makeStyles({
  headingRow: {
    alignItems: 'center',
    columnGap: '4px',
    display: 'inline-flex',
    minWidth: 0,
  },
  infoButton: {
    flexShrink: 0,
    marginBlock: '-2px',
  },
  tooltipBody: {
    display: 'grid',
    paddingBlock: '2px',
    rowGap: '6px',
  },
  scopeList: {
    display: 'grid',
    rowGap: '3px',
  },
  scopeLabel: {
    fontWeight: 'var(--fontWeightSemibold)',
  },
});

function ClientSettingsScopeTooltip({ scope }: { scope: ClientSettingsOverrideScope }) {
  const { t } = useTranslation();
  const styles = useStyles();

  return (
    <div className={styles.tooltipBody}>
      <Text block size={200}>{t('settings.client.scopesInfo.overview')}</Text>
      <div className={styles.scopeList}>
        {CLIENT_SETTINGS_OVERRIDE_SCOPES.map(itemScope => {
          const sourceLabel = t(`settings.client.sources.${itemScope}`);
          const label = itemScope === scope
            ? t('settings.client.scopesInfo.currentScope', { scope: sourceLabel })
            : sourceLabel;
          const entry = t(`settings.client.scopesInfo.entries.${itemScope}`);
          return (
            <Text block key={itemScope} size={200}>
              <Trans
                components={{ label: <strong className={styles.scopeLabel} /> }}
                i18nKey="settings.client.scopesInfo.item"
                values={{ entry, label }}
              />
            </Text>
          );
        })}
      </div>
    </div>
  );
}

export function ClientSettingsSectionHeader({ scope }: { scope: ClientSettingsOverrideScope }) {
  const { t } = useTranslation();
  const styles = useStyles();

  return (
    <div className={SETTINGS_SECTION_HEADER_CLASS}>
      <div className={styles.headingRow}>
        <SectionHeader level={4} title={t(`settings.client.titles.${scope}`)} />
        <Tooltip
          content={{
            // WinUI ToolTipMaxWidth is 320px (.fui-Tooltip__content.fui-Tooltip__content),
            // which wraps each entry line awkwardly in both Chinese and English; widen
            // to 520px so each scope path fits on one line on desktop while staying
            // bounded on narrow viewports.
            // https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ToolTip_themeresources.xaml#L51
            className: '!max-w-[min(520px,calc(100vw-32px))]',
            children: <ClientSettingsScopeTooltip scope={scope} />,
          }}
          positioning={TOOLTIP_POSITIONING}
          relationship="description"
        >
          <Button
            appearance="subtle"
            aria-label={t('settings.client.scopesInfo.label')}
            className={mergeClasses(styles.infoButton, '!text-[var(--winui-text-fill-secondary)]')}
            icon={<Info16Regular />}
            size="small"
            type="button"
          />
        </Tooltip>
      </div>
    </div>
  );
}
