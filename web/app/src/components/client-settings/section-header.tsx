import { Trans, useTranslation } from '../../i18n/translation';
import {
  CLIENT_SETTINGS_OVERRIDE_SCOPES,
  type ClientSettingsOverrideScope,
} from '@floway-dev/gateway-contracts';
import { InfoTooltipButton, SectionHeader, SETTINGS_SECTION_HEADER_CLASS } from '@floway-dev/web-ui';
import { Text } from '@floway-dev/web-winui';

function ClientSettingsScopeTooltip({ scope }: { scope: ClientSettingsOverrideScope }) {
  const { t } = useTranslation();

  return (
    <div className="grid gap-[6px] py-[2px]">
      <Text block size={200}>{t('settings.client.scopesInfo.overview')}</Text>
      <div className="grid gap-[3px]">
        {CLIENT_SETTINGS_OVERRIDE_SCOPES.map(itemScope => {
          const sourceLabel = t(`settings.client.sources.${itemScope}`);
          const label = itemScope === scope
            ? t('settings.client.scopesInfo.currentScope', { scope: sourceLabel })
            : sourceLabel;
          const entry = t(`settings.client.scopesInfo.entries.${itemScope}`);
          return (
            <Text block key={itemScope} size={200}>
              <Trans
                components={{ label: <strong className="font-semibold" /> }}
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

  return (
    <div className={SETTINGS_SECTION_HEADER_CLASS}>
      <div className="inline-flex items-center gap-1 min-w-0">
        <SectionHeader level={4} title={t(`settings.client.titles.${scope}`)} />
        {/* WinUI ToolTipMaxWidth is 320px (.fui-Tooltip__content.fui-Tooltip__content),
            which wraps each entry line awkwardly in both Chinese and English; widen
            to 520px so each scope path fits on one line on desktop while staying
            bounded on narrow viewports.
            https://github.com/microsoft/microsoft-ui-xaml/blob/188f602b27cdb47572b28c380e9c087b02e1ccee/controls/dev/CommonStyles/ToolTip_themeresources.xaml#L51 */}
        <InfoTooltipButton
          content={<ClientSettingsScopeTooltip scope={scope} />}
          contentClassName="!max-w-[min(520px,calc(100vw-32px))]"
          label={t('settings.client.scopesInfo.label')}
          positioning="above"
        />
      </div>
    </div>
  );
}
