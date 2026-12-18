import { useTranslation } from '../i18n/translation';
import type { PluginDiagnosticItem } from '@floway-dev/gateway-plugins-shared';
import { StatusBadge } from '@floway-dev/web-ui';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

export const formatJsonPreview = (value: unknown): string => {
  if (value === undefined) return 'null';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
};

export function PluginDiagnosticsList({
  diagnostics,
}: {
  diagnostics: readonly PluginDiagnosticItem[];
}) {
  const { t } = useTranslation();

  if (diagnostics.length === 0) return null;

  return (
    <ul className="m-0 p-0 list-none grid gap-2">
      {diagnostics.map((item, index) => {
        const symbolRef = item.packageName !== undefined
          ? item.symbolName !== undefined
            ? `${item.packageName}#${item.symbolName}`
            : item.packageName
          : item.symbolName;

        return (
          <li
            className="grid gap-1.5 rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider bg-fui-bg2 p-2.5"
            key={`${item.side}:${item.code}:${item.packageName ?? ''}:${item.symbolName ?? ''}:${index}`}
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusBadge tone={item.severity === 'error' ? 'danger' : 'warning'}>
                {t(`plugins.diagnostics.severity.${item.severity}`)}
              </StatusBadge>
              <StatusBadge tone="neutral">
                {t(`plugins.diagnostics.side.${item.side}`)}
              </StatusBadge>
              <Text font="monospace" size={200} weight="semibold">{item.code}</Text>
              {symbolRef !== undefined && (
                <Text className="text-fui-fg2" font="monospace" size={200}>{symbolRef}</Text>
              )}
            </div>
            <Text block size={200}>{item.message}</Text>
            {item.detail !== undefined && item.detail.length > 0 && (
              <div className="text-[12px]">
                <pre className="m-0 overflow-auto max-h-[160px] rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider bg-fui-bg1 p-2 text-fui-fg2 whitespace-pre-wrap break-all">
                  {item.detail}
                </pre>
              </div>
            )}
          </li>
        );
      })}
    </ul>
  );
}
