import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

const formatJsonPreview = (value: unknown): string => {
  try {
    return JSON.stringify(value, null, 2) ?? 'null';
  } catch {
    return String(value);
  }
};

export function PluginConfigPreview({
  label,
  value,
}: {
  label: string;
  value: unknown;
}) {
  return (
    <div className="grid gap-1">
      <Text size={200} weight="semibold" className="text-fui-fg2">
        {label}
      </Text>
      <div className="text-[12px]">
        <pre className="m-0 overflow-auto max-h-[280px] rounded-[var(--winui-control-corner-radius)] border border-solid border-fui-divider bg-fui-bg2 p-3 text-fui-fg2 whitespace-pre-wrap break-all">
          {formatJsonPreview(value)}
        </pre>
      </div>
    </div>
  );
}
