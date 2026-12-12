import { UpstreamKindIcon } from './upstream-kind-icon';
import type { UpstreamKind } from '@floway-dev/upstream-shared';
import { fluentComponents } from '@floway-dev/web-winui';

const { Text } = fluentComponents;

export function AccountSummary({ kind, subtitle, title }: {
  kind: UpstreamKind;
  subtitle: string;
  title: string;
}) {
  return <div className="flex items-center gap-3 min-w-0">
    <UpstreamKindIcon kind={kind} className="h-8 w-8" />
    <div className="grid gap-0.5 min-w-0">
      <Text block weight="semibold" truncate wrap={false}>{title}</Text>
      <Text block size={200} className="text-fui-fg2" truncate wrap={false}>{subtitle}</Text>
    </div>
  </div>;
}
