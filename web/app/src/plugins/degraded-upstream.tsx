import { PuzzlePieceRegular } from '@fluentui/react-icons';

import { useTranslation } from '../i18n/translation';
import { formatJsonPreview, PluginDiagnosticsList } from './diagnostics-list';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import type { AnyUpstreamWebRegistration, UpstreamConfigSectionProps } from '@floway-dev/upstream-web';
import { fluentComponents } from '@floway-dev/web-winui';

const { MessageBar, MessageBarBody, MessageBarTitle, Text } = fluentComponents;

const DEGRADED_UPSTREAM_SYMBOL = Symbol('floway.degradedUpstreamRegistration');

interface DegradedTaggedRegistration {
  readonly [DEGRADED_UPSTREAM_SYMBOL]?: true;
}

export const isDegradedUpstreamWebRegistration = (registration: AnyUpstreamWebRegistration): boolean =>
  (registration as DegradedTaggedRegistration)[DEGRADED_UPSTREAM_SYMBOL] === true;

function DegradedUpstreamIcon({ className }: { className?: string }) {
  return className === undefined ? <PuzzlePieceRegular /> : <PuzzlePieceRegular className={className} />;
}

function DegradedConfigView({
  diagnostics,
  displayName,
  kind,
  config,
}: {
  diagnostics: readonly PluginDiagnosticItem[];
  displayName: string;
  kind: UpstreamKind;
  config: unknown;
}) {
  const { t } = useTranslation();
  const hasErrors = diagnostics.some(item => item.severity === 'error');

  return (
    <div className="grid gap-3">
      <MessageBar intent={hasErrors ? 'error' : 'warning'} layout="multiline">
        <MessageBarBody>
          <MessageBarTitle>{t('plugins.degraded.bannerTitle', { name: displayName })}</MessageBarTitle>
          {t('plugins.degraded.bannerDescription', { kind })}
        </MessageBarBody>
      </MessageBar>
      {diagnostics.length > 0 && <PluginDiagnosticsList diagnostics={diagnostics} />}
      <div className="grid gap-1">
        <Text size={200} weight="semibold" className="text-fui-fg2">
          {t('plugins.degraded.configPreview')}
        </Text>
        <div className="text-[12px]">
          <pre className="m-0 overflow-auto max-h-[280px] rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider bg-fui-bg2 p-3 text-fui-fg2 whitespace-pre-wrap break-all">
            {formatJsonPreview(config)}
          </pre>
        </div>
      </div>
    </div>
  );
}

export const createDegradedUpstreamWebRegistration = (
  kind: UpstreamKind,
  displayName: string,
  diagnostics: readonly PluginDiagnosticItem[],
): AnyUpstreamWebRegistration => {
  const ConfigSection = ({ record }: UpstreamConfigSectionProps) => (
    <DegradedConfigView
      config={record.config}
      diagnostics={diagnostics}
      displayName={displayName}
      kind={kind}
    />
  );

  const registration: AnyUpstreamWebRegistration & DegradedTaggedRegistration = {
    [DEGRADED_UPSTREAM_SYMBOL]: true,
    kind,
    catalogMode: 'remote',
    defaultName: displayName,
    displayName,
    icon: { kind: 'component', Component: DegradedUpstreamIcon },
    canFetchModelCatalog: () => false,
    formatSummary: (_record, t) => t('plugins.degraded.upstreamSummary'),
    formatPlanLabel: () => displayName,
    cloneForCopy: (source, base) => ({
      ...base,
      kind: source.kind,
      config: structuredClone(source.config),
      state: structuredClone(source.state),
    }),
    prepareFormConfig: record => structuredClone(record.config),
    ConfigSection,
  };

  return registration;
};
